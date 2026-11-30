# Session Storage and Entry Model

This document is the source of truth for how coding-agent sessions are represented, persisted, migrated, and reconstructed at runtime.

## Scope

Covers:

- Session JSONL format and versioning
- Entry taxonomy and tree semantics (`id`/`parentId` + leaf pointer)
- Migration/compatibility behavior when loading old or malformed files
- Context reconstruction (`buildSessionContext`)
- Persistence guarantees, failure behavior, truncation/blob externalization
- Storage abstractions (`FileSessionStorage`, `MemorySessionStorage`) and related utilities

Does not cover `/tree` UI rendering behavior beyond semantics that affect session data.

## Implementation Files

- [`src/session/session-manager.ts`](../packages/coding-agent/src/session/session-manager.ts) — orchestration: tree/leaf, appends, persistence, blobs, lifecycle factories
- [`src/session/session-entries.ts`](../packages/coding-agent/src/session/session-entries.ts) — entry/header types, `SessionEntry` union, `CURRENT_SESSION_VERSION`
- [`src/session/cold-entries.ts`](../packages/coding-agent/src/session/cold-entries.ts) — cold entries: the accessors that read an older entry's body back from its record
- [`src/session/cold-entry-policy.ts`](../packages/coding-agent/src/session/cold-entry-policy.ts) — which entries go cold: the cut, the kind table, the position rules
- [`src/session/cold-entry-store.ts`](../packages/coding-agent/src/session/cold-entry-store.ts) — the store of older entry bodies: temporary file or compressed blocks in memory
- [`src/session/session-body.ts`](../packages/coding-agent/src/session/session-body.ts) — the bodies of indexed storage's full writes: spool file, in-memory copy, or streamed from the lines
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
	"parentSession": "optional lineage marker"
}
```

Notes:

- New session ids are UUIDv7 strings; readers also accept older string ids.
- `additionalDirectories` records normalized, deduplicated workspace roots beyond `cwd`.
- `previousSessionFiles` records prior absolute locations after successful moves.
- `providerPromptCacheKey` carries an inherited provider prompt-cache identity for eligible full forks.
- `taskPromptCacheKey` is a local-only Task sibling family key (`<parent cache key>:<agent name>`), omitted from shares and HTML exports.
   - The executor derives it once the child session exists, regardless of the child's initial model. An empty parent cache lineage derives nothing, so those children keep their own session identity.
   - Until a request uses it, the key lives in a session-scoped, non-persisted stash. The first primary request on a model that opts into `shared-prompt-cache` writes it to the header, so fork and reopen keep it.
   - Each request decides consumption against its own model: an explicit session key wins; otherwise the family key applies only on opted-in models.
   - The stash does not survive a fork, move, branch, new-session reset, or switch to a different session; a rolled-back move or switch restores it.
- `parentSession` is an opaque lineage string. Current code writes either a session id or a session path depending on flow (`fork`, `forkFrom`, `createBranchedSession`, or explicit `newSession({ parentSession })`). Treat it as metadata, not a typed foreign key.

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
`resolvedModelIsFallback` optionally marks a retry-fallback transition. The
reserved role `fallback` is ephemeral: model restoration prefers the configured
default instead of restoring that role's temporary model.

A retry fallback's entry also carries `fallback`: the model it left (`from`),
what moved it (`trigger`: `request-error`, `agent-loop` when the agent loop
stopped the turn itself and no request failed, `usage-preflight`, or
`missing-credential`), and the error or condition (`reason`):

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
| `vibe-session-lifecycle` | Version-1 event with `{ version: 1, id, ownerId, parentSessionId, action, ... }`; `spawn` adds `cli`, `agent`, `childSessionFile`, and `createdAt`; turn events add `turn`; tombstone events add `reason`.                                               | Vibe runtime persists and replays child spawn, turn-started/settled, tombstone, and tombstone-revoked transitions to recover owned child sessions and in-flight state. Invalid or out-of-scope events are ignored.                                                                                                                                                                                                                                                     |
| `autoresearch-control`   | `{ mode: "on" \| "off" \| "clear", goal?: string }`                                                                                                                                                                                                      | The built-in autoresearch command writes mode/goal changes, and experiment-limit shutdown writes `mode: "off"`. `reconstructControlState()` replays valid records on resume to restore whether autoresearch is active and its goal; `clear` removes the goal. See [Autoresearch](./autoresearch.md).                                                                                                                                                                   |
| `system-prompt-digest`   | Hexadecimal string: a hash of the base system prompt blocks (before a per-turn hook override)                                                                                                                                                            | `AgentSession` appends it just before a primary assistant reply with provider output whose prompt differs from the branch's latest record, and carries it onto a rewind branch with the reparented sibling reply. Before a resumed session's first model call, a prefix-bound tool-list rebuild commits only if it reproduces that prompt; without a record it freezes. Memory recall injected into the base prompt is part of the hash, so such sessions stay frozen. |
| `entry_patch`            | `{ patches: Array<{ entryId: string, entry?: { warning?, tokensAfter?, preserveData?, content? }, message?: { retryRecovery?, continued?, contextSnapshot?, elidedOutputTokens?, prunedAt?, content? } }> }`                                          | `SessionManager.patchEntries` appends it when a pass sets fields on entries the file already holds (see [`entry_patch` records](#entry_patch-records)). Every reader that shows or derives from a patched field applies it, except the session picker's preview for a record between its prefix and tail windows; the raw loaders return it unapplied.               |

On resume, a valid latest `session_exit` after a non-terminal conversation tail causes `AgentSession`/SDK initialization to append a synthetic assistant message with `stopReason: "aborted"` and rebuild the display/agent context. A normal exit only triggers that transition when it recorded pending tool calls; abnormal exit kinds can trigger it without that list. This prevents the restored transcript from presenting an interrupted turn as still live.

The strings in the table are reserved for their core consumers. Extensions MUST NOT use them. Use a namespaced identifier such as a reverse-domain or package-qualified name for extension records; a collision can cause core replay logic to interpret extension data as lifecycle state. Unknown namespaced values remain opaque to core session-context reconstruction.

#### `entry_patch` records

A retry saga's `retryRecovery`, the `continued` mark of a failed turn a later turn continued from, a compaction's dead-end `warning`, corrected `tokensAfter` and snapcompact `preserveData`, an elide pass's shortened `content` (of a `custom_message`, or of a user, developer, assistant or tool-result message) with the assistant's `elidedOutputTokens` and the usage anchor's `contextSnapshot`, and a tool result's `prunedAt` are set in place after the entry's line is written. `SessionManager.patchEntries` sets them on the live entries and appends one `entry_patch` record naming each entry and the fields to set, instead of rewriting the file, except when a target's line holds 4 MiB (`TRANSCRIPT_READ_CAP`) or more, newline aside: a collab guest fetches a transcript in replies of at most that size, each ending on a line break, so it cannot read such a line, and `patchEntries` rewrites the file instead, writing that line with the fields set. The size is the line's as the manager last loaded or wrote it, not that of the entry the caller already changed in place. A line loaded from a file is measured as this code would write its entry, so a line that reaches the cap only through another writer's JSON escaping or spacing is not counted, and a patch to it appends a record. It rejects, before changing anything, patches whose record as written the readers would skip, such as a `NaN` count, which the line holds as `null`. The original lines stay, so a reader applies the records before it uses those fields. Records apply in file order (the newest value of a field wins; of two patches in one record, the later in its list), a record may precede its target, when entries share an id a record sets fields on the last of them in the file, and applying them again changes nothing. A malformed record (a field of the wrong type, or a `continued` other than `true`; a content block without the payload its type carries: a text block's `text`, a thinking block's `thinking` and any `thinkingSignature` as a string, a redacted thinking block's `data`, an image block's `data` and `mimeType`, a tool call's `id`, `name` and `arguments` object, a provider fallback's `from.model` and `to.model`, a server tool block's `block`; a counter, or a `contextSnapshot`'s `promptTokens`, `nonMessageTokens` or optional token counts, that is not a finite number), or a patch whose target is missing or lacks a field it names, is skipped. A later full rewrite writes every patched field inline and writes each record with no patches.

The TypeScript implementation is `@oh-my-pi/pi-utils/entry-patches` (no Node API): `applyEntryPatches` over a whole transcript, `EntryPatchReplay` over windows read one after another, which applies a record to a target from an earlier window, holds a record read before its target, applies again to an entry read again the records read before it, and gives an entry back the values it held before the records once a later entry with its id arrives (a line read again, told by its JSON, is not a later entry, so two distinct lines with byte-identical JSON count as one line read again), `entryPatchesOf`, `entryAcceptsPatch`, `patchFitsMessageRole` and `setPatchedFields` for a reader that applies a record to results it stored earlier, and `entryPatchMarkerAt` and `entryPatchRecordsIn` for a reader that finds the records in raw bytes or text without parsing other lines. `packages/coding-agent/src/session/entry-patches.ts` wraps it with logging and the message cache; its doc comment lists every reader. The native archive scanner (`crates/natives/src/transcripts.rs`) has its own reader of the records, limited to what it projects: it validates records by the same rules and applies only the `content` patches of messages, to the last message with each id; a line holding half a surrogate pair, which `JSON.parse` reads, it reads with U+FFFD in its place. The Python scripts that read session files (`scripts/tool_io.py`, `scripts/session-stats/sync.py`) apply them through `scripts/entry_patches.py`, which decides by the same rules and also finds a record whose `customType` is written with JSON `\u` escapes. One fixture, `crates/natives/fixtures/entry-patch-duplicate-id.json`, checks that the whole-file and windowed readers, the stats parser, `sync.py`, the archive index and the native scanner set a record's fields on the same one of two entries that share an id. The stats sync and `sync.py` keep in their cursor the ids the records read so far name, and derive a session's rows again when a later read brings an entry with one of them: the record's target, or a later entry with a patched id. The archive index sets a record's text on the row of the last line with its id, and on no row when that line has none (a tool result, a message without text); it keeps the latest text the records set for each id, the text each patched row was written with, and the ids whose last line has no row, so a row read later takes a record's text and an earlier row with its id gets its own back. A message written without text that a record later gives text is not indexed, and a line whose `type` is not its first key is not read.

- **Apply the records:** resume, fork and adoption of another writer's entries in `SessionManager`, `loadSessionMessagesReadOnly` (`history://`, `agent://`), the HTML export, `omp anonymize`, `omp gc --strip` and its stats identity scans, memory extraction, the session picker (preview, search and status, from its prefix and tail windows), Agent Activity, the persisted Agent Hub metrics, the archive transcript index, the native archive scanner (`archive.messages`, `.transcript`, `.grep`, `.calls`, `.stats`), the Agent Hub transcript viewer (local reads and collab host replies), the RPC subagent transcript (within its read window), collab guests (TUI and web, live frames and the agent drawer), the browser-relay side panel (the records of a later `get_entries` read, on the rows earlier reads brought), `omp stats` (session parse, tail reads, trace, span and request drawers), the compaction benchmark's fresh-start rebuild, and the Python session scripts (`scripts/tool_io.py`, and `scripts/session-stats/sync.py`, whose run rebuilds a session's rows when it reads a record naming an entry an earlier run stored). `history://current/full` renders the live branch, whose entries already carry the patched fields, and leaves the records out.
- **Return them raw:** `loadSessionFile`, `loadEntriesFromFile`, `parseSessionContent`, `visitEntriesFromFileStream`, `visitEntriesFromFile`, the stats parser's `parseAllSessionEntries`, and the `entries` of RPC `get_subagent_messages` (each read applies its own records to its own entries and lists them). Their callers apply the records with `applyEntryPatches`.
- **Carry the patched fields and list the records:** RPC `get_entries` and `get_tree` return the manager's live entries, whose fields are already patched; a record loaded at resume, fork or adoption has its payload emptied. A caller that keeps entries applies only the records a later `since` read returns to them, never the records of the read that returned the entries: replaying an older record can undo a later change that only a full rewrite persisted, such as images an image drop removed from an elided result.
- **Need no record:** readers of other fields (headers, titles, entry ids, usage and cost).

Binaries older than the record ignore it and show the fields as first written.

### `custom_message`

Extension-provided message that participates in LLM context unless `excludeFromContext` is `true` (then it is only drawn and saved, like a `!!` bash row). `content` can be a string or text/image content blocks, and `attribution` records whether the user or agent initiated it.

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
rather than guessing from the historical-display `resolvedModel`. These fields
are preserved in anonymized exports under the same flag, model-identity and
effort rules as other session metadata.
`isolated: true` marks an isolation-worktree child that cannot be cold-revived.
`mountedTools` names the entries of `tools` presented as tool commands rather than top-level
tools; cold revival mounts them again, so the revived session sends the same tool list and tool
inventory. Files without it revive every name in `tools` top-level. Anonymized exports treat it like
`tools`.
`systemPrompt` holds the base prompt blocks a model call was built from (never a per-turn
`before_agent_start` override), and revival replays them unchanged. A session appends a newer
`session_init` when a model call runs on a different base prompt or work-pool yield items
(`workPoolYieldItems`, restored on revival). Older files store one joined string, which revives
as a single block.
`extractSessionInit()` and read-only `peekSessionInit()` expose this contract.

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
- Transcripts of at least 8 MiB stream through the JSONL loader from any storage with `readChunks` (file storage, and indexed storage whose backend reads in chunks); smaller ones, and storages without it (an SDK backend without `readChunks`), use a full text read.
- A streamed read that a full rewrite or delete cuts short (`SessionReadConflictError`, or `ENOENT` after bytes were read) starts again from the beginning, up to three times, and never returns the part read before. A path that the next read finds gone is a missing file, as above. The conflict is thrown after the last retry.
- Malformed records are skipped and counted by the lenient JSONL parser.
- The optional fixed-width title slot is removed and folded into the header.
- If the first logical entry is not a valid session header (`type !== "session"` or missing string `id`) -> returns `[]`.
- `entry_patch` records are returned among the entries, unapplied; call `applyEntryPatches` after migration to read the entries as a resume does.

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

`createBranchedSession(leafId, { copyArtifacts? })` creates a new identity containing only the selected root-to-leaf path. It drops old label records and recreates the resolved labels for retained entries. Unlike a full fork, it does not inherit the provider prompt-cache key. With `copyArtifacts` (used by `AgentSession.fork(entryId)`), the artifacts directory is copied in the background and the new artifact manager waits for the copy before allocating ids or resolving spills (`local://N.log`), as for a move to a sibling file.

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
6. Remove dangling tool calls from replay (unless explicitly retained for a mid-turn transcript), neutralizing protected reasoning metadata on rewritten turns; drop unsafe aborted/error assistant turns and their paired tool results from model context, except a turn marked `continued` (a failed turn a later turn continued from), which stays with its tool results. A `continue-reminder` custom message stays only right after such a turn, past its tool results, rows kept out of context and the custom messages the agent wrote between them; otherwise it is dropped.

## Persistence Guarantees and Failure Model

### Persist vs in-memory

- `SessionManager.create/open/continueRecent/forkFrom` -> persistent mode (`persist = true`).
- `SessionManager.inMemory` -> non-persistent mode (`persist = false`) with `MemorySessionStorage`.

### Write pipeline

Ordinary completed appends update memory and local file storage synchronously after the session file exists. There is no `fsync`, so successful local writes protect against software crashes, not power loss. Indexed Redis and SQL storage update their local view immediately. They publish remotely in an ordered queue, so `flush()` or backend drain must finish to confirm those writes.

If an indexed store has more than 64 MiB of unsettled appends, `waitForAppendAdmission` pauses the turns of the sessions on that store; another store's backlog never pauses them. The wait runs before each model request and before the agent appends tool results that reach `afterToolCall`. It ends when enough appends settle or the turn is aborted. Under the threshold the method returns `undefined`, so a turn has nothing to await. Appends made meanwhile still queue, and a writer's `append` resolves once its own line is stored, so 64 MiB is not a bound on the queue. A wait that lasts 10 s logs one warning (`Session append admission still waiting`) with the bytes queued.

Title changes and atomic batches have their own awaited persistence paths. Streaming partial text is not persisted until the completed message is appended.

- A new ordinary session remains memory-only until it contains an assistant message or a caller invokes `ensureOnDisk()`.
- Before that gate, entries remain in memory; crossing it writes the full title slot, header, and accumulated entries.
- Explicit `newSession()` (including `/new`) calls `ensureOnDisk()` before returning, preserving an empty session boundary across terminals. The `/delete` successor (`drop`) is the exception: it stays lazy, because the fresh terminal breadcrumb already pins this terminal to it and a failed deletion leaves the predecessor as a legitimate resume target; a zero-turn quit must not leave an empty file.
- Afterwards, entries append incrementally.
- Saving an editor draft forces a discoverable header and stores `draft.txt` with a marker; if the draft disappears while only startup metadata remains, close removes that draft-only session. Explicit `ensureOnDisk()` sessions remain resumable.
- Concurrent completed appends supersede an in-flight atomic rewrite with an authoritative full-body rewrite so stale publication cannot clobber them.
- A queued indexed full rewrite stays non-current until confirmation. When a fenced rewrite lands after a successor supersedes it, the manager validates that durable body and records its byte size before retrying the newer transcript.

### Durability operations

- `flush()` drains async disk/storage queues and the open writer (no `fsync`); `flushSync()` drains synchronously supported work or rewrites a non-current file. It cannot confirm queued remote publication; those backends still require awaited `flush()`/drain.
- Atomic full rewrites use storage `writeTextAtomic` with a commit guard and expected byte-size precondition; file storage stages then renames over the target, including an EPERM-safe move-aside fallback.
- Local appends and publication share a cross-process publish lock. A changed byte size raises `SessionWriteConflictError`; lock contention raises `SessionLockError` without publishing the staged rewrite. This is not a content-hash comparison and cannot protect against non-cooperating external writers.
- `FileSessionStorage` holds a process-owned OS lease on each session a process writes, keyed by the session id rather than the file's path, so every process that reaches one journal (through a symlink, a hard link, or after a move) meets the same lease. The lease is `pi-utils` `tryAcquireFileLock` on `<session-owners>/<session-id>`, where `<session-owners>` is `~/.omp/run/session-owners` (XDG: `$XDG_STATE_HOME/omp/run/session-owners`), shared across profiles: on Windows a named mutex, which creates no file; on Linux an open-file-description (`F_OFD_SETLK`) lock and on macOS and other Unix a `flock`, both on a sidecar in that directory. On Linux a lease whose abstract-socket name an older omp build still binds also counts as held. Only write paths claim it, so the first process to write a session owns it; opening a session to inspect it (`omp share`, `--export`, `render`) never does. Managers in one process share the lease; it is released on close or a session switch, and the kernel drops it when its process exits. Processes with different home or state directories do not meet in this lease. A plain copy of a session file keeps its id, so a process writing the copy while the original's writer is live moves to a sibling; a collab guest's replica takes its own id (`parentSession` is the host's) so it never contends with the host.
- A process never writes a session whose lease another live process holds: its first write moves the session to a fresh sibling `<timestamp>_<new-session-id>.jsonl` in the same directory, publishes the whole in-memory transcript there once, and continues appending incrementally. The owner's file is left untouched. Like `fork`, the sibling gets a new session id with `parentSession` pointing at the old one and keeps the provider prompt-cache key, so resume-by-id, the title index, and the picker never see two files for one id. The artifacts directory is copied in the background without overwriting files the moved session has already written; its artifact manager waits for the copy before allocating ids or resolving spills, and `flush()`/`close()` await it. `local://` and `agent://` reads that bypass the artifact manager can miss pre-move files until the copy finishes.
- `moveTo()` refuses, before anything moves or any directory is created, to move a session another live process writes or to replace a destination file whose session (by its header id) another live process writes.
- Another program can check ownership without claiming: `isSessionLeaseHeld(sessionId)`, `omp session lease --json -- <id>...` (`{"held": [...], "unknown": [...]}`), and RPC `get_session_lease` observe the lease without taking it (an `F_OFD_GETLK` query plus a connect probe of the older abstract-socket name on Linux, `F_GETLK` on other Unix, a `\BaseNamedObjects` directory listing on Windows), so they never make a concurrent claim fork the session.
- Under `bun test`, the lease directory is `<os temp>/omp-test-session-owners-<uid>` instead of the real state directory. It is exported as `PI_TEST_SESSION_OWNERS_DIR` when `session-storage` loads; a test that spawns an omp process which writes sessions must pass `env: process.env` (Bun's default is the launch environment), or run under `ci-test-ts`, whose children inherit `PI_TEST_RUNTIME=1` and derive the same directory.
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

- Strings over 500,000 characters are truncated with `"[Session persistence truncated large content]"`, except signed/encrypted provider blocks, signature fields, validated Anthropic native web/tool-search history blocks, Anthropic server-compaction replay carriers, and Cursor server records (`cursorHistory` payloads), which must remain byte-exact for replay.
- Transient `jsonlEvents` is removed.
- If an object has both string `content` and numeric `lineCount`, line count is recomputed after truncation.
- Image data URLs in `image_url` fields are always content-addressed in the blob store and replaced with `blob:sha256:<hash>`, regardless of length. Base64 payloads at least 1,024 characters are externalized in image `content` blocks, `images[]`, snapcompact `frames[]`, and image-generation results.
- Redundant OpenAI Responses `thinkingSignature` copies are omitted when the authoritative reasoning item already exists in `providerPayload`.
- Spilled MCP tool results omit duplicate `details.structuredContent` when the rendered structured output already lives in their truncation artifact.

These projections leave the live entries unchanged. On load, ordinary persisted image references are resolved back to inline payloads. Snapcompact frames stay lazy until context reconstruction selects them. Archives with frames truncated by older persistence code fall back to their retained text or undamaged frames.

## Older Entry Bodies (the Cold Store)

A persisted `SessionManager` keeps whole only the entries the model context reads: those of the current branch from the **cut** on. The cut is the first entry the context keeps of the newest compaction on the current branch (`firstKeptEntryId`, or the entry after `providerReplayThroughEntryId` when `firstKeptEntryId` is empty) and, for the current model, of the newest compaction that model can replay, whichever comes first. With no compaction on the branch, nothing on it leaves memory. An entry off the current branch (another branch of the tree) leaves memory wherever it lies. The cut is computed again after a load, after a compaction (once the context is rebuilt from it), after the leaf moves to another entry, and at the first build for a new model: a context built for a model whose provider or API differs from the model the cut was computed for (the context `/model` builds for the model it switches to, before it records the change, reads no cold entry); entries that cross it are converted or made whole again. A build that only measures a context and does not become the agent's (`buildSessionContext({ measureOnly: true })`, as a fallback's fit check for a candidate model does) moves no cut: the session stays on its model, so its older entries stay cold. An entry made whole keeps the place of its record, and when it goes cold again with the same values it takes that record back instead of writing a new one, so moving the leaf back and forth does not grow the store.

**Where the store lives.** Each loaded manager writes one file under `os.tmpdir()/omp-cold-<uid>/` (`<pid>-<uuid>`), a directory of mode 0700 that each account has to itself. The store uses that directory only when it is a directory (not a link to one) that the account owns with mode 0700, so a directory another account made first makes the store keep its records in memory instead (see below). The file is unlinked as soon as it is open, so its disk is freed when the descriptor closes and a killed process leaves nothing behind. Where the platform has no account id (Windows) the store makes no file and keeps its records in memory (see below): there is no owner to check the store directory against, and a file there takes its directory's access list. A record is the entry exactly as the manager holds it, with image data replaced by blob references. A clone that shares entry objects (`cloneCurrentSession`, `captureState`/`restoreState`) keeps the store open as long as it needs it. `close()` closes the store at once unless a clone still holds it, a clone made with `persist: false` included, which lets go of it in its own `close()`; so close a manager last: an older entry of a closed manager cannot be read. A store a manager let go of otherwise (a switch to another session) closes once it is collected.

**When the store cannot be used.** Where the platform has no account id (Windows), and when no store file can be made under `os.tmpdir()` (read-only, full, missing and impossible to create, under a regular file, or its directory not one the account owns alone), the store keeps its records in memory instead, compressed with zstd (level 3) in blocks of whole records of at most 1 MiB, a larger record in a block of its own; the records still being gathered for the next block stay as bytes. A read of a record in a block decompresses that block, and the reads after it in the same synchronous pass (a full rewrite, a walk over every entry) share it while they stay in that block, so a pass over the records in store order decompresses each block once. The block is dropped as soon as the pass ends (in a microtask): what stays is the parsed record in the cache below, so a read keeps no whole body or block past its pass. The entries go cold exactly as with a file, with the same records, and no other directory is used. Measured on a 361 MB transcript resumed this way, 328.5 MiB of records took 63.4 MiB (0.193 of their size), so the older bodies take about a quarter of their size in memory or less, and on two others a read of one record took 1.6 to 2.0 ms. When a write to the store file fails later (a full disk), the records that write held and every later one go to compressed blocks the same way, and the store tries no write again; the records already in the file are read from it. When an entry's images cannot be written to the blob store as it goes cold (a full disk), or the entry nests deeper than the walk that replaces its images recurses, its record is the entry's JSON with the images inline, written by a writer that keeps its own stack where `JSON.stringify` runs out (Bun's stops near 40,000 levels; a transcript line can nest millions), and the entry goes cold as any other. Only a value JSON cannot write (a cycle, a getter or `toJSON` that throws, a bigint in a value too deep for a recursive walk, a text longer than the engine's longest string) leaves an entry whole, and the next pass tries again; an entry parsed from a transcript holds none of these. A warning is logged, with the reason, the first time a process cannot make a store file (not where the platform has no account id, where it tries none), when a store's write fails, and the first time a store's entry stays whole because its record could not be made.

**What stays in memory before the cut, by kind.** These entries stay whole: every `custom` entry (extension and feature state) except `entry_patch` records, which hold the new bodies of the entries they patch, `session_exit` records (the arguments of the tool calls pending at an exit, of which a resume reads only the newest record's kind and count), `goal-completed` records (each holding a completed goal's objective, which the goal's `mode_change` entries hold too; nothing reads them back), `user_todo_edit` entries (a user's edit of the to-do list, each holding the whole list), `todo_hud_state` choices (each holding the list's JSON text), `experimental_context_notes` revisions and `tool_execution_start` markers (read only for the calls left pending at the end of the branch, after the cut); `model_change`, `thinking_level_change`, `service_tier_change`, `ttsr_injection`, `label`, `credential_pin`, `reset_boundary`, `model_usage` and `title_change` entries; the newest `session_init` on the current path; the newest canonical to-do snapshot on the current path, a `todo` tool result that records the list or a `user_todo_edit`, whichever is newer (what the to-do list restores from); the newest `todo_hud_state` and the newest `mode_change` on the current path (what a resume restores; a goal records a `mode_change` holding its objective every turn, and of an older one a resume reads only its mode and the approved plan file it names, which a cold `mode_change` keeps in memory); the notebook revisions every context build reads (the newest valid one after the last `/clear`, and any newer invalid one); and, for an `experimental-context-rollover` compaction the context starts from, the request its context takes from before the kept entries. Every other entry before the cut, or off the current branch, is **cold**. From the cut on, every `entry_patch`, `session_exit` and `goal-completed` record, a `user_todo_edit` that is not that newest snapshot, a `todo_hud_state` or `mode_change` older than the newest of its kind, and a compaction older than the oldest one a context build reads (the stale entry a snapcompact frame rescue replaces, which keeps its archive text) are cold too, since neither the model context nor a turn reads them; nothing elides them from the file.

**Cold entries.** A cold entry is the same object as before. Its `type`, `id`, `parentId`, `timestamp` and `activeLeafId`, its message's `role`, and every value that is small (a number, boolean, `null`, a string of at most 64 UTF-16 units, or an object or array whose JSON text is at most 320 bytes) stay ordinary properties. Larger values (message content, tool `details`, summaries, provider payloads) become enumerable accessors that read the entry's record back from the store on access, so `JSON.stringify`, spread and `structuredClone` still see every field. A cold message keeps as ordinary properties only the small values of the fields that readers walking the whole branch read on every turn: `role`, `timestamp`, `stopReason`, `provider`, `model`, `api`, `usage`, `responseId`, `toolCallId`, `toolName`, `isError`, `attribution`, `customType`, `display`, `errorMessage`, `prunedAt` and `useless`; every other field of the message (`content`, `details`, `requestControls`, `contextSnapshot`, `duration`, `ttft`, `completedAt`, …) is an accessor whatever its size. Of those fields, a string value of `toolCallId`, `responseId`, `provider`, `model`, `api`, `toolName` or `customType` that is not a blob reference stays an ordinary property whatever its length: these are identifiers a provider or a tool assigns, the per-turn readers key every message by them, and some run past 64 UTF-16 units (an OpenAI Responses tool call id is 81 characters). A cold `user_todo_edit` or `tool_execution_start` entry keeps only its `type`, `id`, `parentId`, `timestamp`, `activeLeafId`, `customType` and a small `runtime`; its `data` is an accessor however small. A cold `custom_message` also keeps, out of sight, whether it is a request a context-rollover compaction can take (a user's request, or the parent's IRC message, which only its `details` tell), decided as it went cold, so the walk that looks for that request on every context build reads no record back. A cold `mode_change` keeps, the same way, the approved plan file its `data` names (or that it names none), so a session's start, which walks the mode changes back to the newest plan mode for an approved plan, reads no record back for the goal mode changes a long goal session holds. The eight most recently read records are kept parsed for the next field read, at most 16 MiB together, each counted with its images resolved to their base64 data (a record in the store holds an image as a blob reference), but for snapcompact frames, which stay blob references in both and are read through `lazyImageDataSync` when a context build selects them. After every 16 MiB of records read back from the store, or written to it by a load, a full collection runs, so one loop over many older entries (an extension reading every message's content at a session start) or the load of a long transcript does not hold the garbage of every record it handled at once; reads served from memory never trigger one.

**Values read from a cold entry are frozen.** Writing into one throws a `TypeError` instead of losing the change. Assigning a field (`entry.message = …`, `message.content = …`) makes the whole entry whole again, and the assignment applies. To change nested values, call `sessionManager.updateEntryBody(id, entry => { … })`: it makes the entry whole, runs the update and returns the entry to the store with its new values; persist with `rewriteEntries()` as for any in-place update. A reader of the recent turns can use `getBranchFromCut()`, the branch from the cut to the leaf, whose bodies are all in memory except the records listed above as cold from the cut on, and `buildTranscriptSinceCompaction()`, the end of the display transcript from the newest compaction on the branch, which the retry check of an idle session reads.

**Load.** Resume, switch, reload, `continueRecent` and `forkFrom` stream the transcript: each entry is migrated and completed as it arrives. When the stream reaches a compaction, the entries before its kept start are written to the store, unless their kind stays whole; the entries since stay whole until a later compaction or the end of the stream decides, so a session with no compaction and no other branch writes nothing to the store. After the stream the entries the cut keeps whole are made whole, stale replay metadata is stripped from what any load-time pass left, every other entry still whole (off the leaf's branch, a record that is cold from the cut on, or one made whole by a pass or the stripping) goes to the store, and blob references of whole entries are resolved. A full write reads each cold entry's record once, one entry at a time, and writes the line the whole entry would give; its images stay blob references, so the write reads, hashes and stores none of them again.

**Diagnostics.** `sessionManager.coldStoreStats()` returns `{ coldEntries, storeBytes, materializations, hydrations, storeInMemory, compressedBytes }`: the entries whose large values are in the store, the bytes of records written, the records read back to serve a field read, the cold entries made whole again, whether the store keeps new records compressed in memory, and the bytes of its compressed blocks. `SessionManager.inMemory()` holds every entry; a copy of it that `persistCopy()` writes moves its older entries to a store as any persisted manager does.

## Storage Abstractions

`SessionStorage` owns filesystem-like operations used by `SessionManager`: synchronous directory/existence/write/stat/list operations; async read, sliced read, write, guarded atomic write, rename, unlink, artifact-aware deletion, title update, writer creation, and backend drain. Optional capabilities include synchronous reads, chunked reads (`readChunks`), streamed full writes (`writeLinesSync`, `writeLinesAtomic`), confirmed remote writes, assistant-turn scans, file locking, session ownership claims, and conditional artifact-aware deletion.

An `IndexedSessionStorage` backend (`SessionStorageBackend`, for an SDK's own store) implements `init`, `loadIndex`, `readFull`, `readSlices`, `writeFull`, `append`, `updateSessionTitle`, `truncate`, `remove`, and `move`. It can also implement:

- `readChunks(path, fromByte)` yields the stored bytes in chunks, in order. Each iterator reads one consistent snapshot or throws `SessionReadConflictError` before yielding bytes from a replacement or after a delete. `ENOENT` means the path was missing when the read began. Without `readChunks`, line scans and full-write read-back read the whole body as a string.
- `writeFullStream(path, chunks, byteLength, mtimeMs, title, expectedSize)` takes a UTF-8 stream and applies the same size check as `writeFull`. The backend must read the stream until it reports done, also after it has received `byteLength` bytes, and only then commit. At that end, indexed storage checks the commit guard of a `writeLinesAtomic` again, and fails the stream if the guard no longer passes. A stream that fails or yields a different byte count must leave the previous body intact. Without `writeFullStream`, the backend receives one string through `writeFull`.
- `appendBatch(path, lines, mtimeMs)` stores the queued lines in order as one atomic write. Throw `SessionAppendBatchRolledBackError` only when the backend knows it stored none of the lines. Indexed storage retries those lines one at a time. If the commit outcome is unknown, propagate another error. Indexed storage never retries a batch reported with another error. Without `appendBatch`, indexed storage uses one `append` per line.

For a backend with `writeFullStream`, `writeLinesSync` and `writeLinesAtomic` first read the lines into a private spool file under the OS temp directory (`omp-spool-<uid>`), or, where the platform has no account id, into compressed blocks in memory; `writeLinesAtomic` prepares that body through asynchronous writes and compression, from a copy of the caller's array taken when it is called, so the caller may change its array meanwhile. If the spool fails, indexed storage measures the lines (`writeLinesAtomic` lets the event loop run between chunks) and streams them through `writeFullStream`: `writeLinesAtomic` from its copy, `writeLinesSync` from the caller's array. A backend without `writeFullStream` receives the joined lines through `writeFull`, with no spool.

On indexed storage, the asynchronous writes of a path (`writeText`, `writeTextAtomic`, `writeLinesAtomic`, a title update, a rename, an unlink, `deleteSessionWithArtifacts`) take their places in one order per path when they are called, before their first await; a rename takes the places of both its paths at once, and `deleteSessionWithArtifacts` takes the places of the session path and of the artifact paths in the index when it is called (an artifact path created after that call is not ordered against the delete). Each write goes to the backend only after every write called before it on any of its paths has settled. A write that fails, also one whose body cannot be prepared, fails only its own caller and lets no later write past those called before it. An atomic write prepares its body while the writes ahead of it settle. A synchronous write (`writeTextSync`, `writeLinesSync`, a writer's append) still queues at once. `drain` also waits for the asynchronous writes that have not queued anything yet.

Implementations and adapters:

- `FileSessionStorage`: real local files
- `MemorySessionStorage`: map/chunk-backed in-memory storage for non-persistent sessions and tests
- `IndexedSessionStorage`: shared local index plus ordered remote publication used by Redis/SQL-backed storage

`SessionStorageWriter` exposes `append`, optional `appendSync`, `flush`, optional `flushSync`, `isOpen`, `close`, and `getError`.

### Manual storage maintenance

`omp gc` previews maintenance by default; `--apply` is required to sweep unreferenced blobs, archive eligible cold sessions, checkpoint database WALs, or prune stale state. Storage maintenance is separate from model-context compaction.

The sessions phase also removes transcript rewrite temps (`.<name>.jsonl.<snowflake>.tmp`, and the same pattern beside registered `--session` files) once they are past the 5-minute write grace. A live rewrite renames its temp into place within milliseconds, so an older one was left by a killed or crashed writer.

The stale-state phase is opt-in: it runs only with `--stale` or when `gc.stale` is enabled (default off), so an unqualified `omp gc --apply` never deletes reports or replicas. It removes `custom-session-files` markers and terminal breadcrumbs whose session file no longer exists once they are a day old (a lazy session's marker names a transcript that is written only on its first turn). A breadcrumb recorded as a fresh `/new` boundary is always kept: `--continue` honors it before its transcript exists, and it is rewritten when the session materializes or replaced by the terminal's next session. For the default agent dir — or a custom agent dir named `agent`, whose parent is treated as the config root — it also expires debug report bundles (`reports/*.tar.gz`) and collab guest replicas (`collab/*.jsonl` plus their artifact directories and custom-session marker) that are both outside the newest `gc.staleRetainNewest` (default 20) and older than `gc.staleRetainDays` (default 30). A replica that a terminal breadcrumb points at, or that a running guest holds open, is kept. Stale state is pruned before the blob sweep, so blobs referenced only by an expired replica are swept in the same run.

The compress phase is opt-in as well: `--compress` or `gc.compress` (default off). It stores every file of a session (the transcript and its artifact tree) with the filesystem's transparent compression once the transcript has been idle for `gc.compressAfterDays` (default 7, `--compress-after-days`); files written more recently are skipped. Session ownership leases are taken only for sessions with files left to compress: a session is skipped while a running process holds the lease of its transcript or of any transcript nested in its artifact tree (subagent sessions, recognized by their session header whatever their file name), and those leases are held while its files are rewritten. Unlike archiving, a session with an interrupted last turn qualifies, since it stays resumable. Paths, bytes, and mtimes are unchanged and no history or stats rows are deleted, so compressed sessions stay listed, resumable, and searchable. A regular file with a single link that spans more than one filesystem block qualifies; already-compressed formats (`.gz`, `.zst`, images) are skipped. The volume holding the sessions root decides the method:

- **APFS (macOS):** detected by matching the directory's device against `apfs` entries in the mount table. `ditto --hfsCompression` writes compressed copies, with the original mtime to the nanosecond, into a fresh `.omp-gc-compress-XXXXXX` scratch directory beside the originals that holds an owner marker. A copy replaces its original only when its size and SHA-256 match and it allocates less space; immediately before the rename, the original's inode, size, and mtime must still match their values at selection and it must still have a single link, and a transcript's check and rename run under the session publish lock that serializes appends. A scratch directory left by a killed run is removed by the next `--compress --apply` run, under the sessions root and the archive root; a directory with that name and no owner marker is removed only when empty. Stats sync and the dashboard watcher skip `.omp-gc-compress-*` directories, so they never ingest a scratch copy. The replaced file is a new inode, so the next stats sync re-reads each compressed transcript once from the start; it replaces the session's rows rather than duplicating them. Appending to a compressed file stores it uncompressed again, which a later run picks up.
- **NTFS (Windows):** detected with `GetVolumeInformationW`, which must report NTFS with per-file compression support. `compact /c` sets LZNT1 compression on each file in place, keeping its inode and timestamps; later appends are stored compressed too. WOF (`compact /exe`) is not used because a write inflates the whole file.

Other filesystems report the phase as unsupported.

The strip phase is opt-in too: `--strip` or `gc.strip` (default off). Providers return state only they can read back, which omp persists so a resumed turn replays natively: signed and encrypted reasoning, the verbatim wire response kept for prompt caching, request controls, uploaded-file references. Once a transcript has been idle for `gc.stripAfterDays` (default 30, `--strip-after-days`), past every provider's cache and response retention, the phase rewrites it without that state: incremental OpenAI Responses histories, Cursor and Gemini native histories, `requestControls`, `inputTransformations`, opaque `thinkingSignature`s, `itemId`s, `redactedThinking` blocks, tool-call `thoughtSignature`s and leftover streaming state, and image `providerFile` references. Each turn then reads like one recorded by another model, which every provider already replays (reasoning as plain text, or not at all). The latest replay turn keeps everything: its run of assistant responses joined by tool results, which a provider replays as one assistant message and validates as a unit, since a resumed tool loop must replay every one of those responses' reasoning unmodified. State with no copy elsewhere also stays: reasoning source markers (`reasoning_content`, including the one a chat-completions `reasoning_details` envelope carries, which the envelope is reduced to), text signatures (OpenAI message phase), Anthropic message controls and native compaction blocks, OpenAI snapshot histories, and compaction entries (an OpenAI remote compaction's stored summary is only a placeholder for its encrypted history). An `entry_patch` record that sets the content of a message outside the latest replay turn loses the same state; a record every reader skips stays as written. It covers each session's transcript and the subagent transcripts in its artifact tree, under the same ownership-lease rules as compression, and archived `.jsonl.gz` sessions, which are recompressed. Lines without replay data keep their bytes, the title slot included, and the transcript keeps its mtime, so session ordering is unchanged; the stats database reparses a rewritten transcript once. The phase runs before archiving and compression so both store the stripped transcripts.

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
- The same DB also contains independent `session_titles` and append-only `session_recaps` tables. A session journals its idle recaps in `session_recaps` whichever session storage keeps it (`FileSessionStorage`, `SqlSessionStorage` or `RedisSessionStorage`); only an in-memory session journals none. `session_titles` indexes file-backed sessions only. Idle recaps do not enter the session JSONL or model context.

Use session files for conversation graph/state replay; use `HistoryStorage` for prompt history UX.
