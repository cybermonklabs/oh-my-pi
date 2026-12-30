# RPC Protocol Reference

RPC mode runs the coding agent as a newline-delimited JSON protocol over stdio.

- **stdin**: commands (`RpcCommand`), extension UI responses, host-tool updates/results, and host-URI results
- **stdout**: a ready frame, command responses (`RpcResponse`), session/agent events, extension UI requests, and host-tool/host-URI requests and cancellations

This is a custom JSONL protocol, not JSON-RPC 2.0.

Primary implementation:

- `packages/coding-agent/src/modes/rpc/rpc-mode.ts`
- `packages/coding-agent/src/modes/rpc/rpc-types.ts`
- `packages/coding-agent/src/session/agent-session.ts`
- `packages/coding-agent/src/session/agent-session-events.ts`
- `packages/agent/src/agent.ts`
- `packages/agent/src/agent-loop.ts`

## Startup

```bash
omp --mode rpc [regular CLI options]
```

Behavior notes:

- `@file` CLI arguments are rejected in RPC mode.
- `--no-ui` (with `--mode rpc` or `--mode rpc-ui`) runs extensions headless: `ctx.hasUI` is `false`, dialogs resolve to their defaults, and extension presentation updates are dropped. With `rpc-ui`, tool UI such as `ask` remains enabled. With `rpc`, no UI requests are emitted except for a host-issued `login`. See [Extension UI Sub-Protocol](#extension-ui-sub-protocol) for the exact boundaries.
- CLI RPC modes disable automatic session title generation (`PI_NO_TITLE=1`) to avoid an extra model call. `rpc-ui` also sets `PI_NO_PTY=1`.
- RPC/ACP pin neutral defaults for settings declaring the corresponding `protocolDefault`, including task isolation/execution, memory, advisor, and advisor tier settings. RPC additionally pins async-job and bash/eval auto-background defaults. Explicit project/global config, `--config`, and isolated settings remain authoritative; on-disk config changes are watched in long-lived CLI RPC processes. Todo settings are not host-defaulted.
- The process claims stdin before extension discovery, then parses it one non-empty JSONL line at a time. Malformed JSON emits a recoverable `command: "parse"` failure and does not terminate the loop.
- At startup it writes a `ready` frame before processing commands. The frame advertises supported protocol versions and transport limits.
- Extension startup (`session_start`) runs after `ready`. Every frame is dispatched as it arrives, so a command sent during startup is answered while startup still runs (a malformed line still gets its `parse` failure at once). A frame that starts a turn, changes the session, changes goal state, or drives the live voice session — `prompt`, `steer`, `follow_up`, `abort_and_prompt`, `new_session`, `switch_session`, `branch`, `fork`, `open_session`, `compact`, `navigate_tree`, `handoff`, `live_start`, `live_connect`, `live_stop`, `live_mute`, and `goal` with any op but `get` — waits for startup to finish. Startup finishes once the `session_start` and `resources_discover` handlers have returned, goal state is reconciled and the first `available_commands_update` is written. It does not wait for a turn that one of those handlers started, so a waiting frame runs while that turn still streams: a `prompt` without `streamingBehavior` then fails as on any streaming turn (see [While streaming](#while-streaming)), and a `steer` goes into that turn. All four live frames wait, and the ones read while startup ran resume in the order they were read: a `live_stop` sent during startup stops the `live_start` sent before it, and a `live_start` sent after a `live_stop` is the request that survives. What orders them is that all four are dispatched off the serial queue, so each begins its wait for startup as it is read, and the four resume in that order when startup ends. Every waiting frame except those four is ordered with the other commands and keeps the place it arrived in; the four live frames take no place in the serial queue at all — after startup as well as during it, so a `live_stop` or `live_mute` sent at any time is answered without waiting behind the commands queued ahead of it. Of the waiting frames, only the four user-input ones and `new_session`, `switch_session`, `branch`, `fork`, `open_session` and `navigate_tree` are numbered as they are read, and only a numbered frame can be withdrawn by an `abort`, `abort_and_prompt` or `abort_and_restore_queue` read after it. An `abort` sent after one of the four user-input frames withdraws it; after an `abort_and_prompt` it withdraws the prompt half only, while the abort half still runs and the frame still answers success. An `abort`, `abort_and_prompt` or `abort_and_restore_queue` read while a waiting `new_session`, `switch_session`, `fork` or `navigate_tree` is still held withdraws that frame too: when startup finishes it is answered `cancelled` instead of running. The withdrawal covers exactly the frames read while startup ran, including one that comes to its turn only after startup because another held frame was ahead of it; a `new_session`, `switch_session`, `fork` or `navigate_tree` read after startup always runs, whatever abort follows it. `branch` and `open_session` are not withdrawn, because their answers carry the branch text and the opened session's id besides `cancelled`; they run when startup finishes, as do the held frames with no cancelled answer at all — `compact`, `handoff`, `goal`, and the four live frames — whether or not an `abort` followed them. A command the dispatcher serializes behind one of the waiting frames it runs inline — `abort_and_prompt`, `new_session`, `switch_session`, `branch`, `fork`, `open_session`, `compact`, `navigate_tree`, `handoff`, and a `goal` that changes goal state — waits with it, while a command sent behind a waiting `prompt`, `steer`, `follow_up`, `live_start`, `live_connect`, `live_stop` or `live_mute` is answered at once, because those seven are dispatched in the background. `set_ask_dialog` is ordered with every other command rather than answered out of band, so a host that wants the ask dialog for a prompt sends it before that prompt. An `extension_ui_response` still reaches the dialog a startup handler awaits; if stdin closes during startup, dialogs the extension awaits are rejected so startup can finish.
- When stdin closes, pending extension UI, host-tool, and host-URI requests are rejected; accepted commands are drained, the session is disposed, pending stdout is delivered, and normal shutdown exits with code `0`. A session-persistence failure still latched at disposal exits with code `1` after delivering its `notice` frame. Closing stdin cancels every `compact` and `handoff` the client sent, direct or slash, before it commits (see [Prompt/Queue Concurrency and Ordering](#promptqueue-concurrency-and-ordering)); ordinary commands sent before the close still run, in order.
- Responses/events are written as one JSON object per line.

## Transport and Framing

Protocol v1 stdout frames are a single JSON object followed by `\n`. The server caps each physical stdout frame at 1 MiB, including the newline. Inbound frames are always one unchunked JSONL object; clients SHOULD keep them within the advertised physical-frame limit. Input is not reassembled from `rpc_chunk` frames.

The initial ready frame uses protocol v1 and advertises the opt-in lossless transport:

```json
{
	"type": "ready",
	"protocolVersion": 1,
	"supportedProtocolVersions": [1, 2],
	"maxFrameBytes": 1048576,
	"maxReassembledFrameBytes": 67108864,
	"supportsBashExcludeFromContext": true
}
```

Clients that support protocol v2 SHOULD immediately send:

```json
{ "id": "protocol-1", "type": "negotiate_protocol", "protocolVersion": 2 }
```

After the success response, oversized stdout objects use an uninterrupted sequence of `rpc_chunk` frames rather than content truncation. Each chunk carries a base64 segment of the UTF-8 JSON object:

```json
{
	"type": "rpc_chunk",
	"chunkId": "rpc-1",
	"index": 0,
	"count": 7,
	"byteLength": 1600042,
	"data": "eyJ0eXBlIjoicmVzcG9uc2UiLC4uLn0="
}
```

Clients MUST validate `chunkId`, `index`, `count`, and `byteLength`, reject interleaved or interrupted sequences, enforce the advertised reassembly limit, concatenate decoded bytes in index order, decode them as strict UTF-8, and parse the result as one JSON object. The TypeScript `RpcFrameDecoder`, exported from `@oh-my-pi/pi-coding-agent/modes/rpc/rpc-frame`, implements this validation. The bundled TypeScript and Python `RpcClient` implementations and the Rust and Go clients negotiate v2 automatically when the ready frame advertises it.

For an oversized `agent_end` in either version, the encoder first removes the leading messages already delivered unchanged in `message_end` frames and adds `messageCount` with the original count. Hosts must retain streamed messages rather than treating `agent_end.messages` as a complete transcript.

Legacy clients may ignore the added ready fields and remain on v1. In v1, an oversized response becomes `success: false` with `error: "RPC response exceeded the transport limit"`; oversized events may have strings, arrays, or object fields elided. If a v2 logical frame exceeds 64 MiB after terminal-frame compaction, responses receive the same overflow error, other events produce `rpc_frame_error`, and `agent_end` falls back to an empty `messages` array plus `messageCount`. Large history APIs should use pagination rather than depending on arbitrarily large logical frames.

Output goes directly to stdout while the reader keeps up. The writer counts the bytes it has handed to stdout that are not yet flushed; once that backlog reaches 8 MiB, later frames spill to a private temporary file that drains in 64 KiB blocks, preserving frame order. Queued output memory stays at about 9 MiB per process (the 8 MiB threshold plus the physical frame that crosses it, at most 1 MiB, plus one 64 KiB drain block), and disk is used only past the threshold; temporary disk usage can grow until the reader catches up. The file is removed when the backlog drains or the process shuts down. Output or spool failures are logged, dispose the session, and exit with code `1`.

Clients MUST continue reading stdout after closing stdin. Normal EOF and extension-requested shutdown wait for pending output delivery; a client that keeps its stdout pipe open without reading can delay exit indefinitely.

### Outbound frame categories (stdout)

1. Ready frame (`{ type: "ready" }`)
2. `RpcResponse` (`{ type: "response", ... }`)
3. `AgentSessionEvent` objects (`agent_start`, `message_update`, etc.)
4. `RpcExtensionUIRequest` (`{ type: "extension_ui_request", ... }`)
5. Host tool requests/cancellations (`host_tool_call`, `host_tool_cancel`)
6. Host URI requests/cancellations (`host_uri_request`, `host_uri_cancel`)
7. Extension errors (`{ type: "extension_error", extensionPath, event, error }`)
8. Available-commands updates (`{ type: "available_commands_update", commands }`), emitted at startup and whenever command metadata changes
9. Prompt completion (`{ type: "prompt_result", id?, agentInvoked, status, error?, sessionSettled }`), unless the response already completed the prompt locally; see [`prompt` payload](#prompt-payload)
10.   Session quiescence (`{ type: "session_settled" }`); see [Yield vs settled](#yield-vs-settled)
11.   Subagent frames (`subagent_lifecycle`, `subagent_progress`, `subagent_event`), gated by `set_subagent_subscription`
12.   Side-question frames (`btw_delta`, `btw_record`); see [Side questions](#side-questions-btw)
13.   Builtin slash-command side channels (`command_output`, `session_info_update`, `config_update`)
14.   Transport overflow notifications (`rpc_frame_error`), when an event cannot fit within the transport limits
15.   Live voice frames (`live_phase`, `live_levels`, `live_transcript`, `live_end`); see [Live Voice Sub-Protocol](#live-voice-sub-protocol)
16.   Draft-only dictation frames (`dictation_state`, `dictation_transcript`, `dictation_end`); see [Dictation Sub-Protocol](#dictation-sub-protocol)

Protocol v2 may wrap oversized logical frames from these categories in `rpc_chunk` frames.

### Inbound frame categories (stdin)

1. `RpcCommand`
2. `RpcExtensionUIResponse` (`{ type: "extension_ui_response", ... }`)
3. Host tool updates/results (`host_tool_update`, `host_tool_result`)
4. Host URI results (`host_uri_result`)

## Request/Response Correlation

All commands accept optional `id?: string`.

- If provided, normal command responses echo the same `id`.
- `RpcClient` relies on this for pending-request resolution.

Important edge behavior from runtime:

- Unknown command responses echo the request `id` when one was provided.
- Malformed JSON and synchronous dispatch failures emit `command: "parse"` without an `id`. Exceptions while handling a recognized command emit a failure with that command's `type` and `id`.
- Ordinary `prompt` handling acknowledges after the message is admitted (queued, given an idle turn slot, or routed to an extension command), not before native `input` handlers or image preparation finish, and without waiting for the agent run. `abort_and_prompt` first awaits the abort, then acknowledges. A failure before admission is the command's error response. A failure after admission can still emit a later error response with the same `id`.
- An accepted `prompt` or `abort_and_prompt` completes exactly once: either its success response carries `data.agentInvoked: false` (finished locally), or a later `prompt_result` frame with the same `id` reports how its work ended. `prompt_result` is always written after the response for that `id`.
- A `prompt` or `abort_and_prompt` that is refused or fails because the agent is busy carries `code: "session_busy"` on its error response and `error.code: "session_busy"` on its `prompt_result`. No other `prompt` or `abort_and_prompt` failure carries that code. A builtin slash command that declines to run while the agent streams (such as `/handoff`, `/retry` or `/move`) is not refused: it answers `success: true` with `data.agentInvoked: false` and no `code`.

## Command Schema (canonical)

`RpcCommand` is defined in `packages/coding-agent/src/modes/rpc/rpc-types.ts`:

### Prompting

- `{ id?, type: "prompt", message: string, images?: ImageContent[], streamingBehavior?: "steer" | "followUp" }`
- `{ id?, type: "steer", message: string, images?: ImageContent[] }`
- `{ id?, type: "follow_up", message: string, images?: ImageContent[] }`
- `{ id?, type: "remove_queued_message", message: string, queue: "steering" | "followUp" }`
- `{ id?, type: "promote_queued_message", message: string }`
- `{ id?, type: "abort" }`
- `{ id?, type: "abort_and_prompt", message: string, images?: ImageContent[] }`
- `{ id?, type: "abort_and_restore_queue" }`
- `{ id?, type: "new_session", parentSession?: string }`
- `{ id?, type: "open_session", sessionDir: string, provider?: string, modelId?: string }`

### Protocol

- `{ id?, type: "negotiate_protocol", protocolVersion: 2 }`

### State

- `{ id?, type: "get_state" }`
- `{ id?, type: "set_fast_mode", enabled: boolean }`
- `{ id?, type: "set_slow_mode", enabled: boolean }`
- `{ id?, type: "goal", op: "get" | "create" | "resume" | "pause" | "drop", objective?: string, token_budget?: number }`
- `{ id?, type: "set_ask_dialog", enabled: boolean }`
- `{ id?, type: "get_available_commands" }`
- `{ id?, type: "get_entries", since?: string }`
- `{ id?, type: "get_tree" }`
- `{ id?, type: "set_todos", phases: TodoPhase[] }`
- `{ id?, type: "set_host_tools", tools: RpcHostToolDefinition[] }`
- `{ id?, type: "set_host_uri_schemes", schemes: RpcHostUriSchemeDefinition[] }`
- `{ id?, type: "set_subagent_subscription", level: "off" | "progress" | "events" }`
- `{ id?, type: "set_event_filter", events: string[] | null, messageUpdates?: "full" | "delta" }`
- `{ id?, type: "get_subagents" }`
- `{ id?, type: "get_subagent_messages", subagentId?: string, sessionFile?: string, fromByte?: number }`
- `{ id?, type: "cancel_subagent", subagentId: string }`
- `{ id?, type: "steer_subagent", subagentId: string, message: string }`

### Model

- `{ id?, type: "set_model", provider: string, modelId: string }`
- `{ id?, type: "cycle_model" }`
- `{ id?, type: "get_available_models" }`

`get_available_models` waits for background model discovery before returning. `set_model` also waits when the requested model is not already in the available catalog; it returns the selected `Model` or a `Model not found: <provider>/<modelId>` failure.

### Thinking

- `{ id?, type: "set_thinking_level", level: ThinkingLevel }`
- `{ id?, type: "cycle_thinking_level" }`
- `{ id?, type: "get_available_thinking_levels" }`

`ThinkingLevel` is `"inherit" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"`. Discovery returns `"off"` followed by the live model's supported efforts, omitting `"inherit"` and the session-only `"auto"` selector.

### Queue modes

- `{ id?, type: "set_steering_mode", mode: "all" | "one-at-a-time" }`
- `{ id?, type: "set_follow_up_mode", mode: "all" | "one-at-a-time" }`
- `{ id?, type: "set_interrupt_mode", mode: "immediate" | "wait" }`

### Compaction

- `{ id?, type: "compact", customInstructions?: string }`
- `{ id?, type: "set_auto_compaction", enabled: boolean }`

`compact` answers with the `CompactionResult` once the compaction ends. Progress
arrives as `manual_compaction_start` and `manual_compaction_end` events (see
[Progress events](#progress-events)). While another manual compaction or
handoff holds the session (for `handoff`, also while an automatic compaction
runs; `compact` stops an automatic one instead), `compact` and `handoff` fail at
once with an error that names it (`Compaction already in progress`,
`A handoff is already in progress`); a `/compact` or `/handoff` prompt reports
the same in a `command_output` frame instead, ending with
`; try /compact again when it ends.` (or `/handoff`), and is not a failure.

### Cache warming

- `{ id?, type: "set_cache_warming", mode: "off" | "streaming" | "idle" }`

Sets `providers.cacheWarming` for the current session without writing `config.yml`.
`off` clears scheduled refreshes and aborts any refresh in flight; `streaming`
warms during active agent runs; `idle` also warms between runs. Enabling warming
does not replay an old, cancelled run: the next real provider request arms it.
Invalid modes return the usual `success: false` response. Success reports the
effective mode after applying the override:

```json
{ "id": "warming-off", "type": "response", "command": "set_cache_warming", "success": true, "data": { "mode": "off" } }
```

The TypeScript client exposes `setCacheWarming(mode): Promise<CacheWarmingMode>`.

### Retry

- `{ id?, type: "set_auto_retry", enabled: boolean }`
- `{ id?, type: "abort_retry" }`

### Bash

- `{ id?, type: "bash", command: string, excludeFromContext?: boolean }`
- `{ id?, type: "abort_bash" }`

`excludeFromContext: true` keeps the run out of model context, like terminal
`!!`: the output is still returned and recorded in the transcript, where
extensions and `get_messages` see it. Non-boolean values are rejected.

Older runtimes ignore unknown fields and would share the output, so send
`excludeFromContext: true` only when the `ready` frame has
`supportsBashExcludeFromContext: true`. `RpcClient.bash()` enforces this; with
the Python, Go and Rust SDKs, check `client.ready` / `Ready()` / `ready()`.

`bash` is dispatched concurrently: the RPC server continues reading commands
while the shell command runs, so `abort_bash` (or any other command) sent
during a long-running `bash` is handled without waiting for it to finish on
its own. The `bash` response is emitted when the command completes; hosts
correlate it via `id`. Ordering across concurrent commands is not guaranteed
— clients MUST match responses on `id`, not on emission order.

### Session

- `{ id?, type: "get_session_stats" }`
- `{ id?, type: "get_session_lease", sessionIds: string[] }` → `data: { held: string[], unknown: string[] }`: which sessions a running omp (this process included) owns, probed without taking their ownership leases. Ids in neither list are free; `unknown` ids could not be probed. `omp session lease --json -- <id>...` answers the same without an RPC child (`--` keeps ids starting with `-` from parsing as options).
- `{ id?, type: "export_html", outputPath?: string }`
- `{ id?, type: "switch_session", sessionPath: string, provider?: string, modelId?: string }`
- `{ id?, type: "branch", entryId: string }`
- `{ id?, type: "fork", entryId?: string }`
- `{ id?, type: "navigate_tree", entryId: string, summarize?: boolean, customInstructions?: string }` → `data: { cancelled: boolean, aborted?: true, editorText?: string }`
- `{ id?, type: "abort_branch_summary" }`
- `{ id?, type: "set_label", entryId: string, label?: string }`
- `{ id?, type: "get_branch_messages" }`
- `{ id?, type: "get_last_assistant_text" }`
- `{ id?, type: "set_session_name", name: string }`
- `{ id?, type: "handoff", customInstructions?: string }`

`handoff` fails while a response is streaming. On success, its payload is `{ savedPath? }` or `null` when no handoff was produced. Session transitions (`new_session`, `switch_session`, `branch`, `fork`, `open_session`) report cancellation when an extension prevents the transition.

A session transition (`new_session`, `switch_session`, `open_session`, `branch`, `fork`, `navigate_tree`, `handoff`) commits at one step: the new or switched session takes over, the leaf moves, or the handoff's compaction is published (with the conversation it leaves, which is built first, so a failure to build it fails the command). A failure before that step is the command's error response, and the session is as it was. A step after it that fails (for example, a hook, a record written after the switch, or the RPC server's own bookkeeping of the change) does not undo the transition: the command still answers `success: true`, and its `data.failuresAfterCommit: string[]` lists one message per failed step, for example `Switched to session <id>, but finishing the switch failed: <error>`. The field is present only when a step failed. The response is the only place these failures show: no `notice` frame repeats them. A transition an extension starts has no response, so its failures arrive as `{ type: "notice", level: "error" }` frames.

`fork` moves the process onto a new session file and returns `{ cancelled }`; read the new `sessionFile`/`sessionId` with `get_state`. With `entryId` (any `message` entry from `get_entries`, such as a user or assistant message), the new file holds the root-to-entry path including that entry plus the session's artifacts, so kept `artifact://` references still resolve, and its header's `parentSession` is the old session file. When `entryId` sits inside an assistant tool-call batch (the assistant message itself, or one of its tool results), the cut extends through the batch's recorded tool results so the fork never ends on tool calls whose results were dropped. When the kept message is the newest of its branch, the cut also goes on through the records written after it (custom and `model_usage` entries, labels, title changes, credential pins, each the only child of the entry before it, up to the branch's end), so the copy reads the cache entry the source left with the same figures; labels are re-created after the last kept entry under new ids, and an entry written after a label hangs from the label's parent. This runs `session_before_branch`/`session_branch` hooks with reason `"fork"`, and the hook's `entryId` is the last entry kept under its own id (never a re-created label). Without `entryId` it copies the whole session and its artifacts (`/fork`), records the old session id as `parentSession`, runs `session_before_switch`/`session_switch` with reason `"fork"`, and reports `cancelled: true` when the session is not persisted. A non-message `entryId` fails. Both variants fail with `code: "session_busy"` while a response is streaming or bash, eval, compaction, handoff, or retry work is running, including work that starts while the fork's hooks or flushes are awaited; a refused fork keeps the current session, its transcript, and its queued next-turn messages and background jobs. The Python client exposes `fork(entry_id=None) -> CancellationResult`.

`navigate_tree` moves the session's leaf to `entryId` in the same session file, as the interactive `/tree` selector does: a user message rewinds past itself (the leaf moves to its parent and `editorText` carries its text), any other entry becomes the leaf. With `summarize`, the abandoned branch is summarized by the session's model (with `customInstructions`, if given) and the summary entry lands at the target. A refusal never moves the leaf or writes to the transcript. An unknown `entryId` (`code: "entry_not_found"`) and a session already busy when the command runs (`code: "session_busy"`, as for `fork`) are refused before any side effect, so a running `btw` question and a waiting goal continuation are left alone. Two refusals come after the navigation has started, so they still cancel a running `btw` question (a waiting goal continuation is held and then resumes): `code: "session_busy"` when work started while the summary was generated, and `code: "ask_reanswer_unsupported"` for an `ask` tool result whose questions the interactive picker could reopen, since re-answering needs that picker (an `ask` result whose original questions cannot be recovered is a plain leaf move). A goal continuation waiting to start is held until the navigation ends and then runs on the new leaf. Read the new transcript with `get_messages`. `abort_branch_summary` stops a running summary: that `navigate_tree` answers `{ cancelled: true, aborted: true }` and nothing moves; it skips the command queue, which would otherwise hold it behind the `navigate_tree` it stops.

`set_label` sets an entry's label, or clears it when `label` is omitted; it fails for an unknown `entryId`.

### Messages

- `{ id?, type: "get_messages" }`
- `{ id?, type: "get_messages_page", cursor?: string, limit?: number }`

`get_messages_page` returns a stable chronological page with `messages`, `totalMessages`, and an opaque `nextCursor` when more messages remain. Cursors are bound to the session ID, durable leaf, and message count. The server rejects stale cursors if the session changes between requests, and refuses to start a paging walk while the session is streaming or compacting. Failed page requests carry a machine-readable `code` on the error response — `session_busy` (session is streaming or compacting) or `stale_cursor` (the snapshot behind the cursor changed, e.g. a background bash appended a message between pages) — so clients can react without matching error-message text. Pages default to 100 messages; `limit` must be an integer from 1 through 256. The page builder normally caps serialized message content at 768 KiB, but always includes at least one message, so a single large message can exceed that budget. A v1 caller can page ordinary histories, but an individual message whose response exceeds the 1 MiB physical-frame ceiling produces an overflow error; retrieving it losslessly requires negotiated v2 framing.

The bundled TypeScript `RpcClient.getMessages()` and Python `RpcClient.get_messages()` drain this paged endpoint automatically after negotiating v2. They retain the legacy monolithic command when connected to a v1 server, and on either `session_busy` or `stale_cursor` they discard partial pages and fall back to the legacy best-effort snapshot. Direct `getMessagesPage()` and `get_messages_page()` calls remain strict so incremental hosts never mix snapshots silently.

### Login

- `{ id?, type: "get_login_providers" }`
- `{ id?, type: "login", providerId: string }`
- `{ id?, type: "get_logout_accounts", providerId: string }` → `data: { accounts: LogoutAccount[] }`
- `{ id?, type: "logout", providerId: string, credentialId: number }` → `data: { remainingSource?: string }`

Login forwards ordinary OAuth input prompts only after the provider emits an
authorization URL. Prompts marked `secret: true` are always rejected with a
failed `login` response directing the user to the terminal UI; no ordinary
`input` request is emitted because RPC does not negotiate whether a host masks
`secret` inputs. (Extension and tool `input` dialogs may still attach an
unnegotiated `secret?: boolean` hint on `extension_ui_request`; see below.)

Logout works per stored credential, as `/logout` does in the TUI, because one
provider can hold several accounts. `get_logout_accounts` lists them (`credentialId`,
`provider`, `label`, `detail`, `type`, and `active` for credentials the session may
be using), active first. `logout` removes one and refreshes that provider's models;
it fails when the credential is no longer stored. `remainingSource` names the source
that still authenticates the provider: another stored credential, an environment
variable, or a config key.

### Word prediction

- `{ id?, type: "predict_word", text: string, cursor: number }` → `data: { suffix: string | null }`
- `{ id?, type: "predict_word_feedback", text: string, cursor: number, suggestion: string, accepted: boolean }`

Composer ghost text for hosts that render their own input box. `text` is the
whole draft and `cursor` a UTF-16 offset into it. The server applies the same
gates as the terminal editor (the cursor must sit at the end of its line and
end a prose word; code, paths, and slash commands get nothing) and answers from the engine selected by
`spelling.autocomplete`; `off` always answers `suffix: null`.

`predict_word` is dispatched concurrently like `bash`, so a slow prediction
never delays other commands; match responses on `id`. Per session the server
keeps one engine request in flight: a request arriving while one runs waits,
and a newer one replaces it, answering the replaced request `suffix: null`.
Hosts may send on every keystroke; only the newest draft reaches the engine.

The first request may take seconds (worst case about two minutes) while the
shared prediction daemon starts and loads its engine. When the daemon cannot
start or answer, `predict_word` fails (`success: false`), and keeps failing
fast for about 30 seconds while the daemon is backed off. Treat failures as
"no ghost text" rather than surfacing them per keystroke.

Send `predict_word_feedback` with the `text` and `cursor` at which a
suggestion was shown: `accepted: true` when the user took it, `false` when
they typed past it. Feedback tunes the engine's learned state.

### Side questions

- `{ id?, type: "btw", question: string, recordId?: string }` → `data: { record: BtwHistoryRecord }`
- `{ id?, type: "btw_cancel", recordId?: string }` → `data: { cancelled: boolean }`
- `{ id?, type: "get_btw_history" }` → `data: { records: BtwHistoryRecord[] }`

See [Side questions (`/btw`)](#side-questions-btw).

## Response Schema

All command results use `RpcResponse`:

- Success: `{ id?, type: "response", command: <command>, success: true, data?: ... }`
- Failure: `{ id?, type: "response", command: string, success: false, error: string, code?: string }`

Data payloads are command-specific and defined in `rpc-types.ts`.

### `prompt` payload

`prompt` is acknowledged once the message is admitted — an idle turn has started for it, it has been pushed onto the steer/follow-up/aside queue while the agent is busy, or it has been routed to a registered extension command (before that command's handler runs) — not after a model turn finishes. Admission runs any image normalization first (and, for a text-only model with vision description enabled, the vision-description call), so those complete before the acknowledgement. The vision-description call is capped at 20 seconds, which keeps the acknowledgement inside the bundled clients' 30-second request timeout; past the cap the image is still saved and the model is told its description is unavailable. The same applies to a `/skill:` invocation sent through `prompt`. A prompt that settles without ever being admitted (dropped by an `abort`, or failing first) is acknowledged once it settles. Gating the acknowledgement does not change completion: the prompt still completes exactly once, through `data.agentInvoked: false` or its `prompt_result` (below).

A `prompt` with no `streamingBehavior` whose text goes to the agent as a new turn (ordinary text, or a builtin slash command that passes a prompt on, such as `/force:<tool> <prompt>`), sent while the agent streams or while another prompt is still being set up, is refused: its error response has `success: false` and `code: "session_busy"`, a response with `success: true` and the same `id` follows it, and its `prompt_result` has `agentInvoked: false`, `status: "error"` and `error.code: "session_busy"`. A `/skill:` prompt that names a skill the session can run as a command (skill commands on, and a skill of that name) is queued as a steer, and any other `/skill:` text is ordinary text. An extension command runs while the agent streams.

`prompt` starts after previously received ordinary commands, such as `new_session` or `set_model`, have completed. Its admission then runs in the background: the RPC server keeps handling later commands — `abort`, `steer`, `follow_up`, `get_state`, and so on — without waiting for slow image normalization or vision description. An `abort` that lands while a prompt's images are still being prepared cancels the vision-description call and drops the prompt, whether it would have started an idle turn or been queued with `streamingBehavior`.

```json
{
	"id": "req_1",
	"type": "response",
	"command": "prompt",
	"success": true,
	"data": { "agentInvoked": false }
}
```

`data.agentInvoked: false` is the completion signal for builtin slash commands that finish synchronously without starting an agent turn; no `prompt_result` follows. Every other accepted `prompt` (and every `abort_and_prompt`) is completed by one `prompt_result` frame carrying the command `id`, once its local outcome or agent yield is known. Background work need not have settled:

```json
{ "type": "prompt_result", "id": "req_1", "agentInvoked": true, "status": "completed", "sessionSettled": true }
```

- `agentInvoked: false`: the prompt finished locally (an extension or custom command that started no turn) or failed before reaching the agent.
- `agentInvoked: true`: the prompt was dispatched or queued for agent work. Normal completion reports when the agent **yielded** — see [Yield vs settled](#yield-vs-settled). An abort that wins before dispatch can still report `true` with `status: "aborted"`. A prompt dispatched as a fresh turn reports the first run that started after it was accepted, at that run's own yield. A late `agent_end` from an earlier run never completes it. A later run never completes it either, also when a steer or follow-up is still queued at its yield. A prompt queued into a live run (`streamingBehavior`) reports at the first yield after its own message left the queue. Other queued messages do not delay it. If `remove_queued_message` or `abort_and_restore_queue` takes its message back before the agent reads it, it reports `status: "aborted"`. After a plain `abort`, a queued prompt whose message stays held waits until that message runs or the host takes it back. An `agent_end` with `yielded: false` (the agent is retrying, compacting, or answering a stop-time reminder) never completes a prompt.
- `status`: `"completed"`, `"aborted"` (interrupted by `abort`, `abort_and_prompt`, or a session transition, dropped by an abort before dispatch, or taken back from the queue by `remove_queued_message` or `abort_and_restore_queue` before the agent read it), or `"error"`.
- `error` (only with `status: "error"`): `{ message, provider?, model?, httpStatus?, retryable, code?, route?, retryAtMs? }`. `message` is the failed turn's `errorMessage`: the provider's error text, which never carries OMP-local diagnostics such as saved request-dump paths. `retryable` marks a transient failure; OMP's own automatic retries have already been exhausted. `code: "cost_cap"` means the session reached `session.maxCost` and OMP did not send the next request; the server keeps running, and later prompts end the same way until the cap is raised. `code: "cyber_policy"` (with `retryable: false`) means OpenAI refused the content for cybersecurity risk; resubmitting the same content is refused again. `code: "model_cooldown"` (with `retryable: true`) means every model the turn may use is cooling past `retry.maxDelayMs`, so OMP sent nothing: `route` is the model whose cooldown ends soonest (`provider/id` with its `@upstream`) and `retryAtMs` when it ends (epoch ms); the prompt stays in the session, and a prompt sent after `retryAtMs` can be served. `code: "context_overflow"` (with `retryable: false`) means the context does not fit the model the turn chose (`route`), compacted or not, so OMP sent nothing. `code: "no_route"` (with `retryable: false`) means no model the turn may use can serve it, each being above the session's effort cap or held back by the turn, and none is cooling, so OMP sent nothing; `route` is the model the turn asked for, and the prompt stays in the session. A prompt that fails before reaching the agent also gets the legacy error response with the same `id` before its `prompt_result`.
- `sessionSettled`: whether the session is already done when the result is written — see [Yield vs settled](#yield-vs-settled). `false` means background work can still wake the agent, another submission is live, admitted, queued or scheduled, or a session change is still running; a `session_settled` frame follows once the session is done, even when no run starts.
- `error.code: "session_busy"` means that the agent was busy: the prompt was refused as described above, or it waited at least 30 seconds for the agent to become idle and another run still held the agent. With this code `retryable` stays `false`: read `code`, not `retryable`, to tell a busy agent from a failed prompt. A client built from an older generated Go, Rust or Python SDK reports a parse failure for a `prompt_result` with this code, and Rust code that names the type of this field must use the `PromptErrorCode` enum.

A failed provider turn is not a failed command: the prompt response is still `success: true`, and the turn ends with a normal terminal `agent_end` whose last assistant message has `stopReason: "error"`. Use `prompt_result.status` rather than parsing that message.

An assistant message's `errorMessage` is the failure's own text (the provider's, or OMP's for a failure it detected itself); OMP's retry and classification decisions read it. `errorDisplayMessage`, when present, is how OMP shows that failure: it adds the rejected request's dump path, the response's retry hint, or a provider-specific explanation, and can name local paths. Show `errorDisplayMessage ?? errorMessage` to a user; decide on `errorMessage`.

Local-only slash commands may emit `command_output` frames before completing. They do not emit `agent_end`.

### Yield vs settled

For agent-invoking work, a prompt's `prompt_result` reports the **agent yield**: it finished its turn (`agent_end` with `yielded: true`), the prompt was aborted before dispatch or by a session transition, or the host took its queued message back before the agent read it. Local-only results and pre-dispatch errors do not require an `agent_end`. A `prompt` queued with `streamingBehavior` while a run chooses its route, when that run ends on its route stop (`model_cooldown`) before any request, is recorded in the session with the run's own input and reports that stop as its `prompt_result`, as the run's own prompt does; when the run resumes tool calls that have no results yet, it is recorded after their results. The **session is done** only when nothing can wake it again — no run is live or admitted, no steer/follow-up is queued, and no background job (auto-backgrounded `bash`, async `task`, `eval`) or pending delivery will inject its result and start a follow-up turn. A `prompt_result` always comes before the `session_settled` that closes the same stretch.

- `session_settled` is written once per stretch of agent activity, when the session becomes done. A stretch opens at `agent_start`, and also at any `get_state.isSettled` or `prompt_result.sessionSettled` that reported `false`, so a busy report is always closed, even when the work it saw ends before dispatch (an admitted prompt that is dropped, fails or completes locally). If background work was pending at the yield, OMP waits it out; any follow-up runs it triggers stream normally (`agent_start` … `agent_end`) before `session_settled`. It always follows the `prompt_result` frames of the final yield. A prompt that never reached the agent emits no `session_settled` when no stretch was open.
- `prompt_result.sessionSettled` answers the same question at the yield, so a host can tear down immediately when it is `true`.
- `get_state` reports `isSettled` (same predicate) and `hasPendingAsyncWork`, for hosts that attach mid-stream.
- While a session change runs, `get_state.isSettled` and `prompt_result.sessionSettled` answer `false`, even when nothing else is busy. A session change is a session transition (a new, switched, forked or branched session, or a tree navigation), or an RPC command or extension action that changes the session or moves in its tree, or a builtin slash command that a `prompt` runs, from its start to its end. `session_settled` closes that answer once the change has ended and the session is done, after the `prompt_result` of each prompt that the change ends.

Wait on `prompt_result` to present a turn's answer; wait on `session_settled` (or `isSettled`) before treating the conversation as finished, e.g. before pausing or recycling a sandbox.

### `open_session` payload

`open_session` binds the process to a host-keyed conversation directory — the runtime equivalent of `--session-dir <dir> --continue`, so a pre-spawned process can adopt a thread after startup. It continues the newest non-empty session in `sessionDir` (or, like `--continue` in a terminal with no record of its last session, the copy of that session's conversation with the newest turn when it went on in another file), or starts a fresh session there when none exists. Reopening the session that is already active (including a still-empty fresh session in the same directory) is a no-op that does not interrupt a running turn; otherwise the current run is aborted as with `switch_session`, and open prompts complete with `status: "aborted"`.

```json
{ "cancelled": false, "resumed": true, "sessionId": "01a0...", "sessionFile": "/srv/threads/t1/2026-...jsonl" }
```

`resumed` is `false` when a fresh session was started. The command fails when the process runs without persistence (`--no-session`).

A successful `open_session` also marks still-open RPC prompt tickets aborted, even for an already-open directory; in that no-op case the underlying turn continues streaming. `cancelled: true` leaves the active session and prompt tickets unchanged.

A resumed session restores its saved model, as `--continue` does. When none of its saved models can be restored (for example, after a model id rename or with no credentials for the provider), `open_session` fails with `Could not restore model <provider/id>` rather than send the transcript to another model. The previous session stays active, and the process keeps serving, but a turn that was running in it has been aborted, as with any session switch. `switch_session` fails the same way.

To bind with a specific model instead, pass `provider` and `modelId` together, as in `set_model`. Like `--model` at startup, they replace the saved model and skip its check. An unknown pair fails with `Model not found: <provider>/<modelId>` before any session change. A resumed session records the model when it differs from the saved one, and an already-open or fresh session selects it as `set_model` does. `switch_session` accepts the same pair. A fresh session selects the model after it starts: when that selection fails, the fresh session stays open, and the response reports the failure in `failuresAfterCommit`. For an already-open session nothing is opened, so a failed selection fails the command, as `set_model` does.

```json
{
	"id": "open-1",
	"type": "open_session",
	"sessionDir": "/srv/threads/t1",
	"provider": "anthropic",
	"modelId": "claude-sonnet-4-5"
}
```

### `remove_queued_message` payload

Remove the first matching user-authored message from the selected pending queue:

```json
{"id":"req_2","type":"remove_queued_message","message":"Use the existing parser","queue":"steering"}
{"id":"req_2","type":"response","command":"remove_queued_message","success":true,"data":{"removed":true}}
```

`message` first matches the original submitted text retained before slash/custom-command rewriting, prompt-template expansion, or `^model` mention substitution; if that finds nothing, it matches the exact queue-chip text. Removal never reruns a command or template to find a match. Queued RPC skill commands retain their original `/skill:<name>` invocation as the chip text. Removal also drops that message's attachments and contiguous preceding hidden user companions (keyword notices, image descriptions, and video source paths), preserving other messages and the other queue.

Companions and their prompt are enqueued and dequeued as a complete group, including in `one-at-a-time` mode. Once that group leaves the pending queue for delivery, a removal request cannot report success after only part of its context has been emitted.

Agent-authored entries never match, including internal handoffs with `role: "user"` and `attribution: "agent"`. Input an extension queued with `pi.sendUserInput(…, { tag })` never matches either, though it shows as a queue chip: the response carries only text, so removing it would lose the tag the extension matches it by; it stays queued and is delivered with its tag. With duplicate text, each request removes only the first matching occurrence; repeating a successful request can remove another occurrence.

The check and removal are synchronous: `data.removed: false` means no matching user message is pending in that queue at dispatch time. Already-dequeued messages and inputs still being preprocessed cannot be cancelled by this command. Live-steered input may remain visible in queue snapshots until the transcript records it, even though it has already left the removable pending queue. It does not resend input, abort a turn, or change interruption behavior. Non-string `message` values and missing or invalid `queue` values produce an error response.

A removal request may hide the chip or restore its draft only after `removed: true`; normal delivery still removes chips through queue snapshots. Older runtimes reject this command; clients must not fall back to aborting or resending queued messages. The TypeScript client exposes `removeQueuedMessage(message, queue): Promise<{ removed, images?, imagesDropped? }>`.

When the removed message carried images, `data.images` lists them (the same `ImageContent` entries `abort_and_restore_queue` returns), so a client can restore the draft with its attachments; text-only messages and `removed: false` responses omit it. If the images would exceed the negotiated transport limit (see `abort_and_restore_queue`), the server omits them and sets `data.imagesDropped: true` instead of failing; the message is still removed. Older runtimes return neither field.

When the removed message is the queued message of an RPC `prompt` sent with `streamingBehavior`, that prompt's `prompt_result` reports `status: "aborted"` and `agentInvoked: true`. It is written after this response.

The official Python client exposes `remove_queued_message(message, queue) -> RemoveQueuedMessageResult`; inspect its `.removed` boolean rather than the result object's truthiness.

### `promote_queued_message` payload

Move the first matching user-authored follow-up to the end of the steering queue:

```json
{"id":"req_3","type":"promote_queued_message","message":"Use the existing parser"}
{"id":"req_3","type":"response","command":"promote_queued_message","success":true,"data":{"promoted":true}}
```

The command moves the existing queued message, including its attachments and contiguous preceding hidden user companions, without reprocessing or duplicating it. `message` matches as for `remove_queued_message`, so agent-authored entries never match, except that input an extension queued with a `tag` can be promoted: promotion moves the message itself, so its tag is kept. With duplicate text, each request moves only the first matching follow-up; repeating a successful request can move another occurrence.

`data.promoted: false` means no matching user follow-up is pending at dispatch time (for example, it was already delivered). Non-string `message` values produce an error response. Existing steering, follow-up, and interrupt modes still apply; promotion does not abort the model stream or guarantee cancellation of running tools. While the agent is idle, a promoted message starts a turn right away, including after a user `abort` — promoting is an explicit request to steer now. The move is reported as one `queue_update` in which the message has already left `followUp` and joined `steering`.

Since `prompt` acknowledges only once the message is admitted (see above), a `promote_queued_message` sent immediately after a queued `prompt`'s acknowledgement reliably observes it. Older runtimes reject this command; clients must not fall back to `steer`, which would enqueue a duplicate. The TypeScript client exposes `promoteQueuedMessage(message): Promise<{ promoted: boolean }>`, and its `prompt(message, images?, streamingBehavior?)` accepts `"steer"` or `"followUp"` to queue a prompt sent while the agent is busy.

The official Python client exposes `promote_queued_message(message) -> PromoteQueuedMessageResult`; inspect its `.promoted` boolean rather than the result object's truthiness.

### `abort_and_restore_queue` payload

Take queued user input back and abort, atomically — the RPC equivalent of pressing Esc in the TUI:

```json
{"id":"req_4","type":"abort_and_restore_queue"}
{"id":"req_4","type":"response","command":"abort_and_restore_queue","success":true,"data":{"steering":[{"text":"Use the existing parser"}],"followUp":[{"text":"Then run the tests","images":[{"type":"image","mimeType":"image/png","data":"..."}]}]}}
```

Before aborting, the server withdraws every user-authored steering and follow-up message, including input the run already took from the queue but never recorded in the transcript: steering the aborted response claimed live, and steering or follow-ups dequeued for its next model call. Input an extension queued with `pi.sendUserInput(…, { tag })` is not returned: the abort records it in the transcript with its tag. Visible queued messages that an extension or agent sent (extension cards from `pi.sendMessage`, a parent agent's steer, agent-attributed prompts with their hidden companions, advisor cards) are not returned and not lost: once the run stops, the abort records them in the transcript without starting a turn, so the model sees them with the next prompt. Other hidden queued context is dropped: `display: false` custom messages (goal/plan/budget notices) and synthetic developer directives. The abort starts no turn from the old queue; if another source started a turn while it was finishing, the visible messages join that turn as follow-ups. A plain `abort` instead requeues stranded steers and drains them into a fresh turn; withdrawing them first with `remove_queued_message` races the agent loop.

`data.steering` and `data.followUp` list the withdrawn messages oldest first, as `{ text, images? }` with `text` being the queue-chip text, so a client can put them back in its editor. The command otherwise behaves like `abort`: it stops goal continuation, cancels input received before it that is not yet admitted (that input is dropped, not returned), and responds after the abort completes. Older runtimes reject this command. The TypeScript client exposes `abortAndRestoreQueue(): Promise<{ steering, followUp }>`.

The response always succeeds, even when the withdrawn input is too large for one response under the negotiated protocol (1 MiB per frame on v1, 64 MiB reassembled on v2). Instead of failing with a transport-limit error, which would lose the already-withdrawn input, the server first omits every entry's `images` and sets `data.imagesDropped: true`, keeping all texts. If the texts alone still do not fit, it returns only the oldest entries that fit (steering first, then follow-ups) and sets `data.truncated: true`; entries after the last one listed are gone. Neither flag is present when the full result fits.

A queued RPC `prompt` whose message this command takes back reports `status: "aborted"`. A prompt whose own run the abort ends reports `aborted` at that run's `agent_end`.

### `get_state` payload

`tokensPerSecond` is a number when output throughput is available and `null`
otherwise. `fastModeEnabled` reports the session's selected model-family tier
(`priority` or `ultrafast`), while `fastModeActive` reports the actual computed
active state. For Fireworks, `providers.fireworksTier: priority` is independent
of the `/fast` family setting, so `fastModeActive` may remain `true` for a model
that `/fast` cannot toggle. Fireworks `-fast` serving variants do not use priority.

For direct Anthropic, a provider rejection of `speed: "fast"` uses a sticky
fallback scoped by the resolved endpoint and exact model: `fastModeEnabled` may
remain `true` while `fastModeActive` is `false`. An explicit `set_fast_mode`
enable expresses retry intent and clears that fallback so the provider attempt
is re-armed.

`slowModeSupported` reports whether `/slow` applies to the active model: the
`flex` service tier on OpenAI- and Google-family models, or the low-priority
lane on direct Anthropic models. `slowModeEnabled` reports whether it is on for
the active model, so it is always `false` when `slowModeSupported` is `false`.
That does not mean a persisted setting was turned off. `slowModeScope` says
where the active model's setting lives: `global` for persisted config that
survives model switches and applies to every session and terminal (Claude low
priority, `providers.anthropic.slowMode`), or `session` for this session's
per-family flex tier. It is absent when unsupported. Re-read all three after a
model change; a `global` change made by another session emits no event.

`usageLimit` reports the active model's account past its usage limit, in a
provider-neutral shape. `stage` is `wrap_up` during a short allowance after the
limit or `low_priority` once the account is served on spare capacity.
`resetsAtSec` is an epoch timestamp for client-local formatting; low priority
may also report `allowanceLeftPercent`, while wrap-up reports whether
`extraUsage` follows. Claude subscriptions are the only producer today. The
field is absent outside both stages. No event carries it, so re-read
`get_state` while a run is active, after `agent_end`, and after slash commands.

```json
{
	"model": { "provider": "...", "id": "..." },
	"thinkingLevel": "off|minimal|low|medium|high|xhigh|max",
	"isStreaming": false,
	"isCompacting": false,
	"steeringMode": "all|one-at-a-time",
	"followUpMode": "all|one-at-a-time",
	"interruptMode": "immediate|wait",
	"sessionFile": "...",
	"sessionId": "...",
	"sessionName": "...",
	"fastModeEnabled": false,
	"tokensPerSecond": null,
	"fastModeActive": false,
	"slowModeSupported": true,
	"slowModeEnabled": true,
	"slowModeScope": "global",
	"usageLimit": {
		"stage": "low_priority",
		"resetsAtSec": 1770000000,
		"allowanceLeftPercent": 62
	},
	"autoCompactionEnabled": true,
	"messageCount": 0,
	"queuedMessageCount": 0,
	"hasPendingAsyncWork": false,
	"isSettled": true,
	"queuedMessages": { "steering": [], "followUp": [] },
	"todoPhases": [
		{
			"name": "Todos",
			"tasks": [
				{
					"content": "Map the tool surface",
					"status": "in_progress"
				}
			]
		}
	],
	"systemPrompt": ["..."],
	"dumpTools": [
		{
			"name": "read",
			"description": "Read files and URLs",
			"parameters": {}
		}
	],
	"contextUsage": {
		"tokens": 1100,
		"contextWindow": 200000,
		"percent": 0.55
	},
	"goal": null
}
```

Fields whose values are `undefined` are omitted from JSON, including an unset
model/thinking level, session name/file, or unavailable `contextUsage`.
`dumpTools` may also include each tool's `examples` alongside its schema.
It lists only the agent's **top-level tool definitions**, not the full mounted
inventory. With the default `tools.xdev: true`, enabled discoverable tools,
including MCP tools, can be mounted as `xd://` devices instead. An MCP tool's
absence from `dumpTools` does **not** mean its server failed to connect. This
applies to both `--mode rpc` and `--mode rpc-ui`.

The agent discovers and invokes mounted tools through the ordinary `read` and
`write` tools:

- `read({"path":"xd://"})` lists mounted devices.
- `read({"path":"xd://mcp__stub_announce"})` returns a device's documentation and input schema.
- `write({"path":"xd://mcp__stub_announce","content":"{}"})` invokes that device with a JSON arguments object. Replace `{}` with the tool's required arguments.

These are **agent tool calls**, not additional RPC command types. Use the actual
device name from the listing; MCP runtime names are sanitized and may differ
from the server's original tool name. For invocation verification, inspect the
current turn's `tool_execution_start` / `tool_execution_end` events and result,
not just assistant text or an earlier transcript entry.

MCP configuration follows the normal [MCP configuration rules](./mcp-config.md):
`disabledServers` and `enabledServers` are active-profile **user** lists, and the
denylist wins over the allowlist. Project config can disable a server with its
per-server `enabled: false`; a project `disabledServers` list is not a substitute
for the user denylist. After editing MCP config files externally, restart the
RPC process to apply and verify the new configuration.

`queuedMessages` holds the same displayable queue-chip text as the `queue_update`
event below. Use this text with `remove_queued_message`, subject to its pending-queue
boundary: live-steered input stays visible until recorded but is no longer removable,
and input an extension queued with a `tag` is listed but never removable.
Clients should render the queue from these snapshots instead of tracking chips
independently, and treat removal responses as confirmation rather than a second
source of truth. `queuedMessageCount` also includes advisor cards and pending
next-turn messages, so it is not necessarily the number of user-authored chips.

### `goal` payload

`goal` manages goal mode with the same lifecycle as the interactive `/goal` command.
Every op answers `{ goal: Goal | null, state: GoalModeState | null }`; `get_state`
carries the same state as `goal`. `goal_updated` events report every change,
including those made by the agent's `goal` tool.

- `get` only reads. It never starts a turn.
- `create` needs `goal.enabled`, a non-empty `objective`, and no active or paused
  goal. It is refused in plan mode, and `token_budget` must be a positive integer.
  It adds the `goal` tool to the active tools.
- `resume` resumes a paused goal (refused in plan mode). `pause` and `drop` restore
  the active tools from before the goal started.
- Failures are ordinary `success: false` responses.

Goals do not continue on their own over RPC unless `goal.continuationModes`
contains `"rpc"`; this covers both `--mode rpc` and `--mode rpc-ui`. When enabled,
`create`/`resume` and each terminal `agent_end` decide whether to start another goal
turn, sent as a hidden `goal-continuation` message.

- The turn starts once the yielding run has fully unwound. At that moment the goal
  must still be active, the session idle with nothing queued, plan mode off, open
  todos not all blocked, and the session not being disposed.
- While the turn is decided but not yet started, `get_state.isSettled`,
  `prompt_result.sessionSettled` and `session_settled` treat the session as busy.
  `session_settled` follows if the continuation is abandoned.
- `abort` stops continuation before the abort takes effect and pauses the
  interrupted goal, so a later prompt does not restart it; only `goal resume` does
  (or `drop` and a new `create`).
- Continuation also stops after a goal turn with no new tool activity. The next
  turn that is not itself a goal continuation (a host prompt, steer or follow-up,
  for example) re-arms it.
- A session change leaves the previous goal and its tool behind and restores a goal
  journaled in the target session. This covers `new_session`, `switch_session`,
  `branch`, `fork` and `open_session`, and the same changes made by extension commands. As
  in the TUI, an active goal stays active across such a change and continues; a goal
  restored when the process starts is paused until `goal resume`. A change is
  detected by the transcript id, so a host-pinned `--provider-session-id` does not
  hide it. A goal turn that is waiting or becomes due while a change is in progress
  is held. If the change is cancelled, or leaves the session unchanged (tree
  navigation, reopening the open session), the goal continues. While such a turn is
  held, the session is not reported as settled.

When the agent completes the goal, the goal tool is removed again and
`get_state.goal` becomes `null`.

### `set_slow_mode` payload

`set_slow_mode` turns `/slow` on or off for the active model, exactly like the
slash command: on OpenAI/Google models it sets or clears this session's `flex`
tier for that family; on direct Anthropic models it writes the persisted global
`providers.anthropic.slowMode` setting (`auto`/`off`), entering an offered
low-priority window on enable and stopping an active one on disable.

```json
{ "id": "req_slow_on", "type": "set_slow_mode", "enabled": true }
```

On success, `data.enabled` reports whether `/slow` is now on for the active
model:

```json
{
	"id": "req_slow_on",
	"type": "response",
	"command": "set_slow_mode",
	"success": true,
	"data": { "enabled": true }
}
```

Enabling on a model without a slow mode fails with
`"Slow mode is unavailable for the current model."`. Disabling on such a model
succeeds with `{ "enabled": false }` and changes nothing, so it never clears
another provider's persisted setting. A non-boolean `enabled` is rejected with
`"set_slow_mode requires boolean enabled"`. A change made mid-run applies from
the next request (stopping an active Claude low-priority window takes effect
immediately); no event announces it, so re-read `get_state`.

### `set_fast_mode` payload

`set_fast_mode` changes whether fast mode is enabled for the session. The
request is:

```json
{ "id": "req_fast_on", "type": "set_fast_mode", "enabled": true }
```

On success, `data` always contains both `enabled` and `active`. These are the
actual computed values: `enabled` reports the session setting, and `active`
reports the resulting active state, including any provider-level Fireworks
priority setting:

For direct Anthropic, an explicit enable also re-arms a provider attempt after
the sticky rejection fallback, even when fast mode was already enabled.

```json
{
	"id": "req_fast_on",
	"type": "response",
	"command": "set_fast_mode",
	"success": true,
	"data": { "enabled": true, "active": true }
}
```

Enabling fast mode on a model without a service-tier family, or an OpenAI-family
model that does not offer the priority tier, fails with the error below:

```json
{
	"id": "req_fast_on",
	"type": "response",
	"command": "set_fast_mode",
	"success": false,
	"error": "Fast mode is unavailable for the current model."
}
```

Disabling fast mode is idempotent, including on an unsupported model. It
succeeds as an off/no-op result, but disabling `/fast` does not override
provider-level settings, so a successful disable does not guarantee
`active: false`. For example, with an unsupported
`fireworks/deepseek-v4-flash` model and `providers.fireworksTier: priority`,
the response reports the session setting as disabled while the provider
priority keeps the computed active state true:

```json
{
	"id": "req_fast_off",
	"type": "response",
	"command": "set_fast_mode",
	"success": true,
	"data": { "enabled": false, "active": true }
}
```

The corresponding `get_state` result reports the same computed state:

```json
{
	"fastModeEnabled": false,
	"fastModeActive": true
}
```

### `set_ask_dialog` payload

`set_ask_dialog` opts the host in to the `ask` extension UI request (see
[Extension UI Sub-Protocol](#extension-ui-sub-protocol)). It is off by default
for every process; until a host enables it, the `ask` tool keeps prompting with
one `select` (plus `editor` for free text) per choice. Builds without the
command answer with a failed `response`, so hosts should keep the `select`
fallback when enabling fails.

The frame is ordered with every other command rather than answered out of band,
so a command queued ahead of it — one still waiting for startup included —
delays when it takes effect. Send it before the prompt it applies to: an
extension handler reads the setting when its run starts, so a handler run that
started before the frame took effect keeps the setting from before it for each
dialog it raises.

```json
{ "id": "req_ask", "type": "set_ask_dialog", "enabled": true }
```

```json
{
	"id": "req_ask",
	"type": "response",
	"command": "set_ask_dialog",
	"success": true,
	"data": { "enabled": true }
}
```

### `set_todos` payload

Replaces the todo state for the current session and returns `{ todoPhases }`. The list is recorded on the current session branch and restored when that branch is reloaded, compacted, or resumed, like an interactive `/todo` edit.
Phases use `{ name, tasks }`; tasks retain `{ content, status, blocker? }`. There
are no phase or task IDs. Status is `"pending"`, `"in_progress"`, `"completed"`,
`"abandoned"`, or `"blocked"`. Snapshot cloning drops extra fields, including
task `details` and `notes`.

```json
{
	"id": "req_2",
	"type": "set_todos",
	"phases": [
		{
			"name": "Evaluation",
			"tasks": [
				{
					"content": "Map the read tool surface",
					"status": "in_progress"
				},
				{
					"content": "Exercise edit operations",
					"status": "pending"
				}
			]
		}
	]
}
```

This is useful for hosts that want to pre-seed a plan before the first prompt.

### `set_host_tools` payload

Replaces the current set of host-owned tools that the RPC server may call back
into over stdio:

```json
{
	"id": "req_3",
	"type": "set_host_tools",
	"tools": [
		{
			"name": "echo_host",
			"label": "Echo Host",
			"description": "Echo a value from the embedding host",
			"parameters": {
				"type": "object",
				"properties": {
					"message": { "type": "string" }
				},
				"required": ["message"],
				"additionalProperties": false
			}
		}
	]
}
```

The response payload is:

```json
{
	"toolNames": ["echo_host"]
}
```

These tools are registered before the next model call. New non-hidden tools
are enabled automatically; new hidden tools are registered without being enabled.
Re-sending `set_host_tools` replaces the previous host-owned set, preserving the
enabled state of surviving host tools. Names must be unique and cannot conflict
with an existing non-host tool.

Definitions also accept `hidden?: boolean`,
`loadMode?: "essential" | "discoverable"`, and `readsSkillUris?: boolean`.
Set `readsSkillUris: true` when the tool can read `skill://` instruction content;
prompt builders use this capability to decide whether to include skill guidance.
An explicit load mode wins. When omitted, known essential built-in names remain
`"essential"`; other host tools default to `"discoverable"`. `toolNames` in the
response lists the registered names.

### `set_host_uri_schemes` payload

Replaces the current set of host-owned URL schemes the RPC server should
dispatch reads/writes through:

```json
{
	"id": "req_4",
	"type": "set_host_uri_schemes",
	"schemes": [
		{
			"scheme": "db",
			"description": "Virtual db row files",
			"writable": true,
			"immutable": false
		}
	]
}
```

The response payload is:

```json
{
	"schemes": ["db"]
}
```

Scheme names are trimmed and lowercased and must match `[a-z][a-z0-9+.-]*`.
`writable` and `immutable` default to `false`. Re-sending `set_host_uri_schemes`
replaces the entire previous set — schemes missing from the new list are
unregistered; an empty list clears all host schemes.

Every built-in scheme (`local://`, `skill://`, `artifact://`, `security://`,
`mcp://`, …) is reserved: RPC hosts cannot register or shadow one, and the
request fails with `Host URI scheme is reserved by OMP: <scheme>://`.

## Event Stream Schema

RPC mode forwards `AgentSessionEvent` objects from `AgentSession.subscribe(...)`.

Common event types:

- `agent_start`, `agent_end`
- `turn_start`, `turn_end`
- `message_start`, `message_update`, `message_end`
- `tool_execution_start`, `tool_execution_update`, `tool_stream_update`, `tool_execution_end`
- `auto_compaction_start`, `auto_compaction_end`, `manual_compaction_start`, `manual_compaction_end`
- `auto_retry_start`, `auto_retry_end`
- `cache_warming_start`, `cache_warming_end`
- `retry_fallback_applied`, `retry_fallback_succeeded`
- `model_changed`, `thinking_level_changed`, `config_warnings_changed`
- `advisor_cost_changed`, `advisor_yielded`
- `ttsr_triggered` (rule injection)
- `todo_reminder`, `todo_auto_clear`
- `irc_message`, `notice`, `goal_updated`
- `queue_update`

### `queue_update` event

```json
{ "type": "queue_update", "steering": ["Use the existing parser"], "followUp": [] }
```

Emitted whenever the displayable steering/follow-up queue changes: a `steer`,
`follow_up`, or queued `prompt` adds to it; delivery into the transcript,
`remove_queued_message`, an abort that drops in-flight queued messages,
or a session switch removes from or clears it. The server coalesces this
against the last value sent — a mutation that leaves the snapshot unchanged
(for example, an agent-authored aside that never renders as a chip) never
re-emits. `steering`/`followUp` mirror `get_state`'s `queuedMessages` field and
carry the queue-chip text accepted by `remove_queued_message` while the message
is still pending (input an extension queued with a `tag` is listed but never
removable). Live-steered messages stay listed until recorded in the
transcript, even after they cease to be removable. Render the queue from this
event rather than tracking chips independently, and treat removal replies as
confirmation of a change rather than independent queue state.

Extension runner errors are emitted separately as:

```json
{
	"type": "extension_error",
	"extensionPath": "...",
	"event": "...",
	"error": "..."
}
```

`message_update` includes streaming deltas in `assistantMessageEvent` (text/thinking/toolcall deltas).

`message_start`, `message_update`, and `message_end` carry a `messageId` string assigned by RPC mode. One message keeps the same id from its start through every update to its end; ids are unique within the process. Records injected mid-stream (advisor cards, IRC messages) get their own id and do not disturb the id of the reply streaming around them.

`set_event_filter` restricts which session event frames are written: pass the event `type` strings to forward, or `null` to forward everything (the default). The response echoes the active selection as `{ events, messageUpdates }`. The filter applies to all events emitted through the session subscription, not just the common types listed above; every other outbound category (responses, `prompt_result`, `session_settled`, extension UI and host tool/URI requests, `extension_error`, `available_commands_update`, subagent frames, side-question frames, builtin slash-command side channels, and session-persistence and `btw-history` `notice` frames) is unaffected by this filter. Hosts that fail closed on unknown event kinds can pin the set they understand here instead of breaking when OMP adds an event.

The optional `messageUpdates: "delta"` projects only `message_update` frames to `{ type: "message_update", messageId, message: { role }, assistantMessageEvent }`: `assistantMessageEvent.partial` is omitted, while all other event fields (including subtype, `delta`, and `contentIndex`) are preserved, and enough is added to rebuild the message client-side. `text_start`, `thinking_start`, and `toolcall_start` carry `block`: the shell of the content block at `contentIndex`, with its streamed content emptied (`text` and `thinking` are `""`, a tool call's `arguments` are `{}`; its `id`, `name`, and other metadata are kept), so the deltas that follow always apply from empty. The server snapshots a block when it handles the event, not when the model emitted it, so a start's snapshot can already hold text that a later delta delivers; hence the emptying. `text_end` and `thinking_end` keep `content` and add `block`: the same block without its text, so its signature and other metadata (`textSignature`, `thinkingSignature`, ...) are available; rebuild the block as `{ ...block, text: content }` or `{ ...block, thinking: content }`. `image_end` carries the whole image as `content` and `toolcall_end` the whole tool call as `toolCall`; each is the block at `contentIndex`. A `start` (a restart of the streaming message within a turn) carries `message`: the whole message to restart from; that snapshot can likewise be ahead of the deltas that follow, so treat each block's `*_end` as authoritative for its final content. `text_delta` and `thinking_delta` carry the text to append to the block at `contentIndex`; `toolcall_delta` carries a fragment of the tool call's arguments JSON, and the arguments are complete only in `toolcall_end`'s `toolCall`. Rebuilding covers the message's `content`: `usage`, `responseId`, `stopReason`, and the other message fields arrive only in `message_end`. `message_start`, `message_end`, and all other frames are unchanged; `message_end` still carries the full message and is authoritative: it can differ from the rebuilt content, for example when inline-edit recovery lifts edit payload text out of a text block and synthesizes an `edit` tool call just before it. Block kinds with no start event also arrive only in full there. Hosts must still accept chunked protocol-v2 frames for large blocks and full messages. Switching modes mid-message does not change its `messageId`. The projection applies to the session's own frames only: `subagent_event` payloads forwarded under `set_subagent_subscription` level `"events"` keep their full `message_update` snapshots.

Each command replaces the whole filter state: omitting `messageUpdates` resets it to `"full"`, the default, which retains the original full snapshots. An invalid `events` shape (anything other than `null` or an array of non-empty strings), or a mode other than `"full"` or `"delta"`, returns an error without changing either setting. Event names are not checked against a fixed catalog; unknown non-empty names are accepted. Projection works in protocol v1 and v2, including with `events: null`. Detect support from the echoed `data.messageUpdates` field: older servers ignore the option and do not echo it. This opt-in is raw-protocol only; the TypeScript `RpcClient` and Python client keep their full-message listener contracts.

`agent_end` has this session-level shape (in addition to optional telemetry fields):

```ts
{
  type: "agent_end";
  messages: AgentMessage[];
  isTerminal?: boolean;
  yielded?: boolean;
  awaitingAsyncWork?: boolean;
}
```

`yielded` is `true` when the agent finished its turn: the end is terminal, or the session resumes only for queued input or background-job results. It is `false` while the agent continues its own work (retry, compaction continuation, stop-time reminders). Frames from older runtimes omit it; treat those as yielded only when terminal.

`isTerminal: false` means a continuation or possible async delivery remains.
`awaitingAsyncWork: true` identifies a non-terminal end whose only possible
resume is a background-job result; cancelled or suppressed delivery may mean
no follow-up run occurs. If a scheduled continuation is dropped or an async
wait ends without a wake, the session can publish a second, terminal `agent_end`
for the same loop. The optional fields keep older frames terminal-compatible
when `isTerminal` is absent. Use `yielded` for a prompt's yield and
`session_settled` for quiescence, rather than assuming every non-terminal end
guarantees another turn.

### Progress events

These events report work the host should show as a thread notice. RPC mode
always forwards them, subject only to `set_event_filter`.
Servers that predate `manual_compaction_start` and `manual_compaction_end`
report a manual compaction only through the `compact` response.

| Event                                          | When                                                                                                                               | Payload                                                                                                                                        |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `manual_compaction_start`                      | A manual compaction began: the `compact` command, `/compact`, or an extension's `ctx.compact()`. The live turn is already aborted. | `mode?`: the `/compact <mode>` subcommand                                                                                                      |
| `manual_compaction_end`                        | That compaction ended.                                                                                                             | `aborted`, and one of: `result` (committed), `skipped: true` with `errorMessage` (nothing to compact), or `errorMessage` (failed or cancelled) |
| `auto_compaction_start`, `auto_compaction_end` | An automatic compaction (threshold, overflow, idle, incomplete response) began or ended. Never sent for a manual compaction.       | `reason`, `action`; `result?`, `aborted`, `willRetry`, `errorMessage?`, `skipped?`                                                             |
| `retry_fallback_applied`                       | A retryable failure switched the session to the next model of a `retry.fallbackChains` chain.                                      | `from`, `to` (model selectors), `role`, `reason?` (the error)                                                                                  |
| `retry_fallback_succeeded`                     | The fallback model answered.                                                                                                       | `model`, `role`                                                                                                                                |
| `ttsr_triggered`                               | Rule injection: a TTSR rule matched the streamed output and its text was injected into the conversation.                           | `rules`: each rule object carries at least `name`, `path`, and `content`                                                                       |
| `goal_updated`                                 | Goal mode changed, through the `goal` command or the agent's `goal` tool.                                                          | `goal` (or `null`), `state?`                                                                                                                   |

Every manual compaction sends exactly one start/end pair. When a configured
method fails and the next one is tried, the fallback stays inside the same pair.
A `compact` call refused before it starts (another compaction is running, or
`/compact <mode>` was given focus text it does not take) sends no pair.

```json
{ "type": "manual_compaction_start" }
{ "type": "manual_compaction_end", "aborted": false, "result": { "summary": "…", "firstKeptEntryId": "…", "tokensBefore": 48210, "details": {} } }
{ "type": "manual_compaction_end", "aborted": false, "skipped": true, "errorMessage": "Already compacted" }
{ "type": "retry_fallback_applied", "from": "anthropic/claude-sonnet-4-5:high", "to": "openai/gpt-4o-mini", "role": "default", "reason": "Request failed: overloaded_error: provider returned error 503" }
{ "type": "ttsr_triggered", "rules": [{ "name": "no-forbidden", "path": "/repo/.omp/rules/no-forbidden.md", "content": "Never write the forbidden word." }] }
```

### Cache warming events

Each refresh handed to the provider stream emits one start and one matching end
(a session disposed mid-refresh emits no end).
Warm-or-stop decisions that do not send a request emit neither. These are
session events, so **both types must be listed in `set_event_filter` when a filter
is active** to observe complete refresh lifecycles:

```ts
{
  type: "cache_warming_start";
  phase: "streaming" | "idle";
  provider: string;
  model: string; // model id
}
{
  type: "cache_warming_end";
  phase: "streaming" | "idle"; // same phase as the matching start
  provider: string;
  model: string;
  outcome: "hit" | "miss" | "error" | "aborted";
  usage?: Usage;
  warmingStopReason?: string;
}
```

- `hit`: the refresh read cached tokens without writing a new cache entry.
- `miss`: it read no cached tokens or wrote cache tokens; warming stops.
- `error`: no response was available or the response reported an error; warming stops.
- `aborted`: the run was cancelled or replaced while the refresh was in flight.

`usage` is present only when the refresh was recorded as a `model_usage` entry
(`purpose: "cache-warm"`, or `"cache-warm:extension-override"` when an extension
forced it). This includes paid misses, errors, and `aborted` refreshes the
provider had already accepted (usage reported before the cancellation); an
abort before the provider responded has no usage. Summing `usage.cost.total`
attributes the warming costs already included in `get_session_stats`, rather
than adding another charge.

These events are ordinary session events, so `--mode json` output includes them
as well.

`warmingStopReason` explains why warming stopped because of or during the
refresh, for example `"refresh missed the cache"`, `"refresh failed"`,
`"cache warming disabled"`, or `"conversation context changed"`. It is absent
when warming continues: the refresh rescheduled, or a new request replaced the
run.

### Available commands

`get_available_commands` returns `{ commands }`, and the same array is pushed
in `available_commands_update` frames at startup and after command metadata
changes. Each command has `name`, `source`, and optional `aliases`,
`description`, `input.hint`, and `subcommands`.

Command discovery is intentionally an OMP dialect: Pi's `get_commands` (a
`RpcSlashCommand[]` projection over extensions → prompt templates → skills) is
not served because OMP's richer catalog (builtins/custom/MCP/file commands,
broader `source` enum, no Pi `sourceInfo`) is not wire-compatible with it.

### Pi-compatible history/tree commands with OMP-native entry payloads

The commands and reconciliation semantics below are Pi-compatible, but the
returned `SessionEntry` payload union is OMP-native, not wire-identical to
Pi. Concretely: Pi `model_change` carries `provider` + `modelId` while OMP
carries a combined `model` plus role/fallback metadata; Pi uses a `usage`
entry where OMP uses `model_usage`; and OMP has additional entry types (for
example service-tier, title, mode, credential, and reset records). A
permissive client that consumes the common structural subset
(`id`/`parentId` plus message entries) can share one durable-history
algorithm across both, while a strict Pi `SessionEntry` decoder cannot assume
identical payloads.

`get_entries` reads the canonical append-history (not the active branch only)
and returns `{ entries, leafId }`. Without `since` it returns all entries in
append order; with `since` it returns entries strictly after the matching
durable entry id. An unknown `since` fails explicitly with
`code: "unknown_since"`. `get_tree` returns the raw session tree as
`{ tree, leafId }` straight from `SessionManager`, not a UI projection. Each
node lists its child nodes in `children`, two JSON levels under it, so the
answer for a long session nests tens of thousands of levels deep: a chain of
50,000 entries nests about 100,000 levels. Many JSON readers stop at a depth
limit (Rust's `serde_json` at 128 levels, Go's `encoding/json` at 10,000,
Python's `json` at its recursion limit), and a reader, walk or free that
recurses once per level can overflow its stack, so a host must read, walk and
free this answer without recursion. The Python, Go and Rust SDKs read it at
any depth.

Both answers come from the live `SessionManager`, so they list the session's
`entry_patch` records (see [session format](./session.md)) among their entries
and tree nodes, and the entries already carry each record's fields. The
TypeScript `RpcClient` (`getEntries`, `getTree`) and the Python, Go and Rust
SDK clients (`get_entries`/`GetEntries`, `get_tree`/`GetTree`) list no record:
an entry whose parent is a record, and a `leafId` that names one, take the
record's parent (none for a record line with no `parentId`; also for a record
an earlier `since` read returned), and a record node's children take its place
in the tree. They never apply a record again: a record the server holds keeps
fields a later rewrite-only pass replaced in its entry, so applying it would
bring the replaced values back.
Rust `Client::call` and Go `Commands` return the answer as the server sent it.

`get_available_thinking_levels` returns `{ levels }`: the selectable levels
for the live model with `"off"` first (it is accepted by
`set_thinking_level` but excluded from the effort-only model helper). OMP-only
`auto`/`inherit` selectors are intentionally omitted from discovery.

Lifecycle stays OMP: `agent_end` carries `isTerminal`, `yielded`, and optional
`awaitingAsyncWork`; `prompt_result` correlates prompt completion and
`session_settled` reports quiescence. There is no Pi `agent_settled` frame.
These, `agentInvoked`, `open_session`, `set_event_filter`, `messageId`, `ready`,
negotiation, chunking, host tools, and subagents are OMP extensions a
Pi-family adapter must dialect around.

### Subagent subscriptions

Subagent forwarding defaults to `"off"`. `set_subagent_subscription` selects:

- `"off"`: no forwarded subagent frames
- `"progress"`: lifecycle and progress frames
- `"events"`: lifecycle, progress, and full subagent event frames

`get_subagents` returns the registry snapshot sorted by subagent index and id.
`get_subagent_messages` selects a transcript by `subagentId` or a registered
`sessionFile` (`subagentId` takes precedence); arbitrary file paths are rejected.
`fromByte` supports incremental reads, defaults to zero, and is clamped to a
non-negative integer. Non-finite values fail. The result contains `sessionFile`,
`fromByte`, `nextByte`, `reset`, raw transcript `entries`, and `messages` from
message entries. Only complete newline-terminated records are consumed; reuse
`nextByte` on the next request. A missing transcript returns empty arrays.
If `fromByte` exceeds the current file size, or no record ends right before it
(the transcript was rewritten since the last read), reading restarts at byte
zero and reports `reset: true`; drop what the earlier reads returned.
The server applies the `entry_patch` and `tool_result_prune` records among the
entries it read to those entries (see [session format](./session.md)), and
lists the records in `entries` as written; a record that names an entry before
`fromByte` changes nothing in this response. Of the entries that share an id, a
record names the last in the file.
The clients (`RpcClient.getSubagentMessages` in TypeScript,
`get_subagent_messages`/`GetSubagentMessages` in the SDKs) apply the response's
`entry_patch` and `tool_result_prune` records to its entries in journal order
and list no `entry_patch` record (a `tool_result_prune` record stays among the
entries), and return each patch whose target the response lacks, a prune as the
patch that sets the result's `content` to its notice and its `prunedAt`, in file
order, as `entryPatches` (`entry_patches` in Python and Rust, `EntryPatches` in
Go). The response's `messages` follow its entries as the client returns them,
with the server's withheld placeholders in their places. An entry whose
parent is a record takes the record's parent (none for a record line with no
`parentId`), also for a record an earlier response of the same session file
returned since the last response from byte zero or with `reset: true`: for
that a client keeps the id and parent of each record it hid, per session file,
and no entry. A caller that holds the entries of earlier responses applies
each patch, in order, to the last entry it holds with its `entryId` when
`entryAcceptsPatch` holds, with `setPatchedFields` (from
`@oh-my-pi/pi-utils/entry-patches`, or the SDK's port of them).
A record can lie before the entry it names (a `tool_result_prune` written
before the result it blanks was read back), and a response can end between
them. The clients list the patches of such a record as well, and keep the
patches of every record they read, per session file and entry id, until a
response from byte zero or with `reset: true`: when an entry with that id
arrives in a later response, they set the patches' fields on it before that
response's own records. A patch whose target never arrives stays listed and is
never dropped.
When that entry shares its id with an entry an earlier response returned, the
records name the later entry, and the earlier one must hold its own values
again:
- If the client set the records' fields on the earlier entry itself (the
  records came in a response before it), it keeps that entry's values as the
  server sent them, sets them back, and lists the entry in `restoredEntries`
  (`restored_entries` in Python and Rust, `RestoredEntries` in Go). TypeScript,
  Python and Go set them back on the object the earlier call returned; Rust
  returns a copy. A caller puts each restored entry in place of the last entry
  it holds with its id, before it applies `entryPatches` and adds `entries`.
- Otherwise (the server applied a record in the earlier entry's own response,
  or the caller applied a listed patch to it), the client reads the transcript
  again from byte zero and returns that response, with `reset: true`.
- If that read from byte zero would come back to the same response (a
  transcript longer than one response, see below, whose second response holds
  the later entry), the client does not read again: it returns the response
  and lists the ids of those earlier entries in `unrestoredEntryIds`
  (`unrestored_entry_ids` in Python and Rust, `UnrestoredEntryIDs` in Go).
  Those earlier entries still hold the records' fields. To find that case, a
  client keeps, per session file, the `nextByte` of the response that last made
  it read again, and does not read again for a response that starts before it,
  until the server reports `reset: true` for the session file.

So a caller that drops what it holds on `reset`, puts `restoredEntries` in
place, applies `entryPatches`, and adds `entries` holds the entries a read of
the whole transcript gives, except the entries listed in `unrestoredEntryIds`.
One response returns at most 8 MiB of the transcript (more only when a single
record is longer than 4 MiB), so a client reading a long transcript repeats
the request from `nextByte` until `nextByte` stops advancing.

The Agent Hub's transcript viewer and the collab web drawer read a transcript
the same way and have the same limit. The viewer reads a session file in
windows of about 8 MiB; a collab host replies to the viewer and to the drawer
with at most 4 MiB at a time. When an entry shares its id with an earlier entry
whose fields a record of the earlier entry's own read set, each reads the
transcript again from byte zero, once. When that read would come back to the
same window, they keep the earlier entries as they are and show a warning under
the transcript that names their ids: those entries show the changes the records
made to the later entry. The warning stays until the next read from byte zero.
The viewer also writes the ids to its log, and the drawer to the browser
console.

### Cancelling subagents

`cancel_subagent` hard-kills one subagent currently listed by `get_subagents`
(foreground or background, at any nesting depth) without aborting the parent
turn. It uses the same path as the Agent Hub kill: the subagent's live turn is
aborted and its registry entry becomes an `aborted` tombstone, so the owning
`task` call settles with an aborted result. The kill stops the subagent without
discarding it: a later `write agent://<id>` message or Agent Hub revive brings it
back from its transcript.
When `set_subagent_subscription` is `"progress"` or `"events"`, a
`subagent_lifecycle` frame with `status: "aborted"` follows.

```json
{ "id": "req_1", "type": "cancel_subagent", "subagentId": "OmpWorker" }
{ "id": "req_1", "type": "response", "command": "cancel_subagent", "success": true, "data": { "cancelled": true } }
```

`cancelled` is `false` when the id is not a running subagent of this session:
unknown, another session's same-name agent, finished (including a subagent
whose result the parent already accepted, or whose run failed or stopped and
is only being cleaned up, even before its terminal lifecycle frame), or
already cancelled, so hosts can treat it as idempotent. If the
`aborted` tombstone cannot be persisted, the subagent is still aborted and
disposed, and the command returns an error response with the write failure.

### Steering subagents

`steer_subagent` sends a message to a subagent `get_subagents` lists as running,
as its user. A mid-turn subagent is steered the same way Agent Hub chat does,
at its next step boundary; a message that lands after the running turn's last
steering poll, as that turn ends, is not taken by that turn and may start one
turn of its own once the turn ends. A subagent between turns (for example a
synchronous subagent waiting for its own eval `agent()` job) does not start a
turn for the message: it is queued as a next-run steer, which waits on the
subagent's queue and reaches its next turn, which its task executor starts (a
yield reminder) or
a finished job's result starts, before that turn's first model call. The
subagent's own session decides which of the two applies, when the message
reaches it; the parent's view of the subagent, which can lag behind a subagent
running on a worker thread, does not decide. The
message is recorded in the subagent's own transcript; it is not attributed to
the parent agent, and the parent sees only the subagent's eventual result.
Isolated (worktree) subagents run in-process and are steered the same way.

```json
{ "id": "req_1", "type": "steer_subagent", "subagentId": "OmpWorker", "message": "Drop the glob, keep the direct path." }
{ "id": "req_1", "type": "response", "command": "steer_subagent", "success": true }
```

The response arrives once the message is accepted: for a mid-turn subagent,
once it is queued into the running turn; for a subagent between
turns, once its next turn has taken the message into its context. A client
must allow for that wait, which lasts until the subagent's next run. The
TypeScript `RpcClient.steerSubagent` sets no deadline unless its `timeoutMs`
option asks for one. The Python, Go and Rust SDKs time a request out after
30 s by default, and each has one way to give this command longer:

- Python: the `RpcClient` constructor's `request_timeout`, which applies to
  every command that sets no timeout of its own; `steer_subagent()` takes none.
- Go: `Client.Call(ctx, "steer_subagent", omprpc.SteerSubagentCommand{…}, timeout)`;
  the generated `SteerSubagent` always waits `DefaultTimeout` (30 s).
- Rust: the client's default deadline, `ClientOptions::default_timeout` at
  spawn or `Client::set_default_timeout`, which applies to every command that
  declares no timeout of its own; `Client::call` takes none.

A client timeout only stops the wait: the message stays on the subagent's
queue, and its next turn still takes it unless the subagent stops first (see
the failure responses below); the response then arrives with no call waiting
for it. Do not send the message again after a timeout: the subagent would get
it twice. Each
`steer_subagent` answers for its own message: two sent with the same text are
two messages, and a turn that takes one answers only that one. It does
not wait for the turn to finish, except for an extension command that itself
waits for one, since a mid-turn message answers once the subagent's `prompt()`
has handled it. Like `prompt`, the command starts in queue
order but waits for acceptance in the background, so later commands
(including `abort`) are not held behind it. For a mid-turn subagent, as in
Agent Hub chat (not RPC `steer`), the message goes through the subagent's
`prompt()`: extension, custom and file slash commands run and prompt
templates expand. For a subagent between turns it is queued like RPC `steer`:
prompt templates expand and extension commands are refused.

Failure responses:

- missing/empty `subagentId` or blank `message` → validation error
- `subagentId` not currently listed as running by `get_subagents` (unknown,
  finished, already cancelled, another session's agent, or one whose result
  the parent already accepted or whose run already ended, even before its
  terminal lifecycle frame) → `error: "Subagent not running: <id>"`
- the subagent drops or rejects the message before accepting it (for example
  an abort or a usage-limit preflight denial lands first) →
  `error: "Subagent refused the message: <reason>"`
- a subagent between turns stops before another turn takes the message (its
  result is accepted, it is cancelled or aborted, or its run ends), or the RPC
  session shuts down first (stdin closes, or an extension calls
  `pi.shutdown()`) → the next-run steer is taken back off the subagent's queue,
  so no later turn delivers it, and
  `error: "Subagent's run ended before the message reached it: <id>"`
- the RPC session's shutdown has already begun when the command runs, whatever the subagent's state (mid-turn or between turns) → nothing is sent, and `error: "Subagent's run ended before the message reached it: <id>"`
- the subagent stops, and the message is no longer on its queue although no
  turn took it (someone else removed it, or the subagent's session is gone) →
  `error: "The message was not delivered to subagent: <id>"`

### Side questions (`/btw`)

`btw` asks the TUI's `/btw` side question: one ephemeral model turn over the
current session's context (including a turn still streaming), answered as
text with no tool use. The question and answer are never added to the
transcript; they are checkpointed in the session's BTW history sidecar, which
the TUI `/btw` history reads too. With `recordId`, the question is a follow-up
in that topic and its earlier turns are replayed as context.

```ts
type BtwStatus = "running" | "complete" | "cancelled" | "error" | "interrupted";
interface BtwHistoryTurn {
	question: string;
	answer: string;
	status: BtwStatus;
	createdAt: number;
	updatedAt: number;
	error?: string;
}
interface BtwHistoryRecord extends BtwHistoryTurn {
	id: string;
	leafId: string | null;
	followUps?: BtwHistoryTurn[];
}
```

A record's latest turn is its last follow-up, else the record itself.
`interrupted` marks a turn whose process died while it ran.

```json
{ "id": "req_1", "type": "btw", "question": "why does this test need a lock?" }
{ "type": "btw_record", "record": { "id": "1596…", "question": "why does this test need a lock?", "answer": "", "status": "running", "leafId": "a1b2c3d4", … } }
{ "id": "req_1", "type": "response", "command": "btw", "success": true, "data": { "record": { … } } }
{ "type": "btw_delta", "recordId": "1596…", "delta": "Two workers " }
{ "type": "btw_record", "record": { "id": "1596…", "answer": "Two workers …", "status": "complete", … } }
```

The `btw_record` frame for the started turn and then the response arrive once
the question is checkpointed as running; the turn starts only after that, so
every `btw_delta` and later `btw_record` follows the response. A `btw_record`
frame carries the full record at every lifecycle change (started, complete,
cancelled, error); the last one for an id wins. Side questions run beside the
main agent: they neither wait for nor block a running prompt.

One side question runs at a time per session. `btw_cancel` bypasses the
command queue and cancels the running question, or a `btw` still starting
(which then fails), only if it is topic `recordId` when given. It answers
`cancelled: false` when nothing matching is running, including for a `btw`
still queued behind other commands. `new_session`, `switch_session`,
`branch`, `fork`, `open_session`, extension-initiated session changes and shutdown
cancel a running question and wait for its checkpoint first, even if the
change is then vetoed.

`get_btw_history` lists the current session's records newest first; a running
record carries its partial answer, so a host that reconnects can rebuild its
view. While nothing runs it re-reads the history from disk, so topics the TUI
added are listed and can take follow-ups; a topic another process is still
answering reads as `interrupted`. The list is not paged: a history larger than
the transport limit fails like any oversized response (protocol v2 chunks it).

Failure responses for `btw`:

- blank `question`
- another side question is still running or starting
- `recordId` is unknown
- no active model
- the history cannot be saved (including a topic another process still holds)
- cancelled by `btw_cancel` or a session change before it started

A checkpoint that fails after the response is reported as a
`{ type: "notice", level: "error", source: "btw-history", message }` frame.
The answer is kept in memory: the next `btw` and every session change retry
it first, and while it still cannot be saved they fail with
`/btw history could not be saved: …` and the session stays where it is. At
shutdown the process exits anyway and reports the loss as another such notice.
If the retry finds the topic deleted or rewritten on disk (for example by
another process), it can never succeed: the answer is reported lost as another
such notice and dropped, and the `btw` or session change proceeds.

## Prompt/Queue Concurrency and Ordering

Ordinary commands run on a serialized queue. Extension UI responses and host
tool/URI updates/results bypass that queue, so they can complete a request
while its command handler is waiting. `bash`, `predict_word`, `btw_cancel`,
`abort_branch_summary` and the four live commands (`live_start`,
`live_connect`, `live_stop` and `live_mute`) also bypass the serial queue and
are tracked as background command work; their responses may arrive out of
order. A `live_stop` or `live_mute` therefore takes effect without waiting for
a command queued ahead of it, or for the connect a `live_start` is still
running.
`prompt`, `steer`, `follow_up` and `steer_subagent` start in queue order but
await admission in the background, and `dictation_start` likewise answers only
once recording has started, so their responses may also arrive after later
commands'. `compact` and `handoff` run in queue order like other commands, so
every frame behind them waits for their answer. An `abort`,
`abort_and_prompt` or `abort_and_restore_queue` read after one of them stops
its pass as soon as it is read (or, if it was read while the pass still
waited, before the pass starts), and the pass answers as cancelled in its own
place; the abort frame itself still runs in its own place. An abort read while
startup still runs stops nothing, as startup's own rule says.
`abort_and_restore_queue` still takes the queued input back only in its own
place, after any earlier frame that edits that queue (a
`remove_queued_message` sent before it still finds its message). Until then
nothing delivers that input: neither the stopped pass's cleanup nor a turn
that starts meanwhile takes it.

Closing stdin cancels `compact` and `handoff`, direct or slash, before they
commit: a pass that runs or waits behind other frames when stdin closes answers
`Compaction cancelled` or `Handoff cancelled` (a `/compact` or `/handoff` prompt
ends without output) and appends nothing, and one still waiting for startup or
in an extension's `input` hook is refused before it touches the session. Ordinary
frames sent before the close still run and answer in order. A one-shot client
that writes one frame and closes stdin, such as
`printf '{"type":"compact"}\n' | omp --mode rpc`, therefore gets
`Compaction cancelled`: keep stdin open until the answer arrives, then close it.

### Immediate ack vs completion

Ordinary `prompt` requests are **acknowledged without waiting for the agent run**;
`abort_and_prompt` first waits for the abort. Builtin slash-command handlers and
skill-file loading can delay acknowledgement:

```json
{ "id": "req_1", "type": "response", "command": "prompt", "success": true }
```

That means:

- command acceptance != run completion
- a prompt completes via `data.agentInvoked: false` on its response or via its own `prompt_result`
- a run completes on an `agent_end` frame where `isTerminal !== false`; that frame carries no prompt identity, so correlate prompts through `prompt_result`
- native `input` handlers run once, in submission order, before command, skill, or queue dispatch. Later input waits until the earlier submission is admitted, including an idle skill's vision description, and does not wait for its model turn. An `abort` cancels input received before it that is not yet admitted, even if that input is still in a hook. A successful `new_session`, `switch_session`, `branch`, `fork` or `open_session` does the same for input received before it; a vetoed one cancels nothing, and input sent after the session change runs in the new session.
- the session is done only at `session_settled`: background jobs can wake the agent after it yields

### While streaming

`AgentSession.prompt()` requires `streamingBehavior` during active streaming:

- `"steer"` => queued steering message (interrupt path)
- `"followUp"` => queued follow-up message (post-turn path)

If omitted during streaming, an ordinary prompt fails with `code: "session_busy"`.

Providers supporting live steering may consume queued steering during the
streaming response; otherwise it is delivered at a turn/tool-batch boundary.
`follow_up` waits until the agent would otherwise stop.

Input typed in the interactive terminal while its `/compact` or `/handoff` ran
is delivered first once the pass commits, ahead of input other surfaces queued
meanwhile, such as a `steer` or `follow_up` from this protocol, each once and
in order. If that delivery is interrupted (Esc) while a follow-up typed during
the pass is still queued, the follow-up keeps its place at the front, and a
`steer` that arrives then does not start a run by itself (after any other
interrupt, a queued steer does): it waits for the next run a person or a client
starts, and is delivered after that follow-up.

### Queue defaults

From `packages/coding-agent/src/modes/settings.ts` (also the core `Agent` defaults):

- `steeringMode`: `"one-at-a-time"`
- `followUpMode`: `"one-at-a-time"`
- `interruptMode`: `"immediate"`

CLI settings can change these initial values. `set_steering_mode`,
`set_follow_up_mode`, and `set_interrupt_mode` affect the calling session only;
they do not write global `config.yml`. `set_auto_compaction` and
`set_auto_retry` likewise use session-scoped settings overrides.

### Mode semantics

- `set_steering_mode` / `set_follow_up_mode`
   - `"one-at-a-time"`: dequeue one delivery group per queue drain, keeping hidden companions with their user message
   - `"all"`: dequeue the entire queue at once
- `set_interrupt_mode`
   - `"immediate"`: queued steering raises a cooperative signal for foreground tools, allowing auto-backgroundable work to step aside; it does not hard-kill or skip non-interruptible tools
   - `"wait"`: omit that cooperative steering signal and let side-effecting work finish before injecting steering at the tool-batch boundary
   - In both modes, interruptible waits are cancelled or skipped when steering arrives. This setting is not equivalent to `abort`.

## Extension UI Sub-Protocol

Extensions in RPC mode use request/response UI frames. `--no-ui` disables the extension runner's UI in both RPC modes: extensions see `ctx.hasUI === false`, dialogs resolve to their defaults without emitting frames, and presentation updates (`notify`, `setStatus`, `setWidget`, `setTitle`, `set_editor_text`) are dropped.

`--mode rpc-ui` independently enables the tool UI context, including with `--no-ui`:

- `ask` still sends `select` requests. Free-text answers use `editor` with `promptStyle: true`; `ask` does not send `input` requests. Dialog cancellation can send `cancel`.
- Other callers using the tool UI context retain its supported dialog methods (`select`, `confirm`, `input`, `editor`, and cancellation) and presentation methods (`notify`, `setStatus`, string-array `setWidget`, `set_editor_text`, and opt-in `setTitle`). `--no-ui` is not a transport-level filter on these methods.
- Tool approval prompts use the extension runner, not the tool UI context. Under `--no-ui`, tools requiring approval fail closed with a no-interactive-UI error rather than sending an approval dialog, just as with `--mode rpc --no-ui`.
- MCP authentication challenges do not gain an RPC UI handler in either mode; the interactive-mode MCP auth handler is not installed.
- A host-issued `login` is independent of both UI settings: it can emit `open_url`, progress `notify`, and non-secret `input` requests after the authorization URL. Provider login prompts marked `secret: true` and prompts before an authorization URL remain unsupported.

Use `--mode rpc --no-ui` for a host without a tool UI surface; use `--mode rpc-ui --no-ui` to answer tool dialogs while keeping extensions headless. Plain `--mode rpc-ui` enables both extension and tool UI.

### Outbound request

`RpcExtensionUIRequest` (`type: "extension_ui_request"`) methods:

- `select`, `confirm`, `input`, `editor`, `ask`, `cancel`
   - `select` keeps labels in `options: string[]` and, when any option has a
     description, emits a positionally aligned
     `optionDetails: Array<{ description?: string }>` array. Hosts that do not
     render descriptions can continue using `options` alone.
   - `input` carries `title: string` and optional `placeholder?: string`,
     `timeout?: number`, and `secret?: boolean`. `secret` is an unnegotiated
     host hint from `ExtensionUIDialogOptions.secret`; hosts that support
     masked input should hide typed characters when `secret: true`.
   - `ask` is emitted only after `set_ask_dialog` enables it. It carries every
     question of one extension `ui.askDialog` call (the `ask` tool instead walks
     its HTML form field by field through `select`, `input` and `editor`):
     `questions: Array<{ id: string, question: string, header?: string, options: Array<{ label: string, description?: string, preview?: string }>, multi?: boolean, recommended?: number }>`
     plus `timeout?: number`. `options` never include an "Other" entry; hosts
     always offer free text.
- `notify`, `setStatus`, `setWidget`, `setTitle`, `set_editor_text`
- `open_url` (emitted by RPC login flows): includes `url`, optional `launchUrl`, and optional `instructions`. When present, `launchUrl` is a short loopback redirect and is the recommended copy target so terminal truncation cannot corrupt OAuth query parameters.

Runtime note:

- Automatic session title generation is disabled in RPC mode, and `setTitle` UI
  requests are also suppressed by default because most hosts do not have a
  meaningful terminal-title surface. Set `PI_RPC_EMIT_TITLE=1` to opt back in to
  the UI event only.

Example:

```json
{
	"type": "extension_ui_request",
	"id": "123",
	"method": "confirm",
	"title": "Confirm",
	"message": "Continue?",
	"timeout": 30000
}
```

### Inbound response

`RpcExtensionUIResponse` (`type: "extension_ui_response"`):

- `{ type: "extension_ui_response", id: string, value: string }`
- `{ type: "extension_ui_response", id: string, confirmed: boolean }`
- `{ type: "extension_ui_response", id: string, cancelled: true, timedOut?: boolean }`
- `{ type: "extension_ui_response", id: string, answers: Array<{ id: string, selectedOptions: string[], customInput?: string }> }` (answers an `ask` request)

`select` and `input` resolve to `undefined`, and `confirm` to `false`, on
cancellation, timeout, or signal abort. Signal abort emits a `cancel` request
with `targetId`. `editor` supports cancellation and signal abort but has no wire timeout.
Presentation methods and `open_url` are fire-and-forget and require no response.

If a dialog has a timeout, RPC mode resolves to a default value when timeout/abort fires, and emits
`{ method: "cancel", targetId }` so the host closes the dialog; a later answer to it is ignored. For `ask`, a timeout
(omp's timer or a host `cancelled: true, timedOut: true` reply) answers every question with its recommended
option, else its first.

`answers` must list one entry per question in request order, with each `id` equal to that question's `id`.
`selectedOptions` holds exact option labels without duplicates; a multi-select may be empty. A single-select
(`multi` absent or false) takes at most one option and not both an option and `customInput`. `customInput`
is trimmed and ignored when empty. Any other shape fails the `ask` tool call instead of guessing.

```json
{
	"type": "extension_ui_request",
	"id": "ui_9",
	"method": "ask",
	"questions": [
		{
			"id": "db",
			"question": "Which database?",
			"options": [{ "label": "Postgres" }, { "label": "SQLite" }],
			"recommended": 1
		},
		{
			"id": "features",
			"question": "Which features?",
			"options": [{ "label": "Auth" }, { "label": "Billing" }, { "label": "Search" }],
			"multi": true
		}
	]
}
```

```json
{
	"type": "extension_ui_response",
	"id": "ui_9",
	"answers": [
		{ "id": "db", "selectedOptions": [], "customInput": "DuckDB" },
		{ "id": "features", "selectedOptions": ["Auth", "Search"] }
	]
}
```

Terminal-only UI features are unsupported: component factories, custom
headers/footers/editors, raw terminal input, autocomplete composition, theme
switching, and tool expansion. `getEditorText()` returns `""`;
`pasteToEditor()` falls back to `set_editor_text`.

## Host Tool Sub-Protocol

RPC hosts can expose custom tools to the agent by sending `set_host_tools`, then
serving execution requests over the same transport.

### Outbound request

When the agent wants the host to execute one of those tools, RPC mode emits:

```json
{
	"type": "host_tool_call",
	"id": "host_1",
	"toolCallId": "toolu_123",
	"toolName": "echo_host",
	"arguments": { "message": "hello" }
}
```

If the tool execution is later aborted, RPC mode emits:

```json
{
	"type": "host_tool_cancel",
	"id": "host_cancel_1",
	"targetId": "host_1"
}
```

### Inbound updates and completion

Hosts can optionally stream progress:

```json
{
	"type": "host_tool_update",
	"id": "host_1",
	"partialResult": {
		"content": [{ "type": "text", "text": "working" }]
	}
}
```

Completion uses:

```json
{
	"type": "host_tool_result",
	"id": "host_1",
	"result": {
		"content": [{ "type": "text", "text": "done" }]
	}
}
```

Set top-level `isError: true` on `host_tool_result` to reject the pending host tool call and surface the returned text content as a tool error.

## Live Voice Sub-Protocol

RPC hosts can run a GPT live voice session (the realtime surface behind the
terminal's `/live`) bound to the RPC session. The realtime model talks to the
user through the machine's microphone and speakers and delegates work into the
RPC session as ordinary turns, so delegated work runs with the session's model
and any host tools registered through `set_host_tools`. At most one live
session runs per RPC server.

### Commands

- `{ id?, type: "live_start", voice?: string, instructions?: string }` → `data: { voice?: string }`
- `{ id?, type: "live_connect", sdpOffer: string, voice?: string, instructions?: string }` → `data: { voice?: string, sdpAnswer: string }`
- `{ id?, type: "live_stop" }`
- `{ id?, type: "live_mute", muted?: boolean }` → `data: { muted: boolean }`

`live_start` responds once the session is connected and recording, so it is
dispatched concurrently like `bash`; `live_stop` sent meanwhile cancels the
connection and the pending `live_start` then fails. `voice` defaults to the
`live.voice` setting and the response reports the voice used; with
`live.provider: openai`, which sends GPT-Live no voice, the response has none and
`voice` is ignored. `instructions` replaces the bundled live prompt; it is
rendered as a Handlebars template with `{{username}}` and `{{firstName}}` of the
local OS account. Starting while a session is connecting, active, or closing, or
while dictation is active, fails.

`live_connect` starts the same session with the audio on the client's own
WebRTC peer instead of the host's microphone and speakers. `sdpOffer` is that
peer's offer: one sendrecv Opus audio track plus an `oai-events` data channel.
Apply the returned `sdpAnswer` to the peer right away; the response comes once
the call is signaled and its control socket is open. A missing or empty
`sdpOffer` fails without starting anything. The peer handles echo cancellation
and mute: `live_mute` only moves the phase to `muted`, so silence the peer's
microphone track while that phase lasts. The server sends no `live_levels` and
no `speaking` phase for these sessions. `voice`, `instructions`, `live_stop` and
the frames work as for `live_start`. The server cannot see the client's peer, so
send `live_stop` when that peer disconnects (`connectionstatechange` to `failed`
or `closed`); otherwise the session stays open.

`live_stop` responds after the session has stopped and succeeds when none is
active. `live_mute` sets the microphone mute, or toggles it when `muted` is
omitted, and fails when no session is active.

```json
{ "id": "l1", "type": "live_start", "instructions": "You are Carly. Greet {{firstName}}." }
{ "id": "l1", "type": "response", "command": "live_start", "success": true, "data": { "voice": "sol" } }
```

### Frames

Live frames are not session events: `set_event_filter` never drops them.

- `{ type: "live_phase", phase }` on every phase change; `phase` is one of `connecting`, `listening`, `working`, `speaking`, `muted`, `error`.
- `{ type: "live_levels", input: number, output: number }` — microphone and speaker RMS in `[0, 1]`, at most one frame per 100 ms. Intermediate values are dropped; the latest values are always delivered. Not sent for `live_connect` sessions.
- `{ type: "live_transcript", role: "user" | "assistant", turn: number, text: string, final: boolean }` — the accumulated text of one turn; later frames for the same `role` and `turn` replace earlier ones until `final: true`.
- `{ type: "live_end", error?: string }` — exactly once per session when it ends, carrying the failure when it ended on one (including a failed `live_start` or `live_connect`).

Closing stdin, or `pi.shutdown()`, stops an active live session before the
process exits.

### `/live` as typed input

A `prompt` whose text is `/live on`, `/live off` or `/live status` drives the
same session as `live_start` (host audio) and `live_stop`, and so does an
extension's `sendUserInput` with that text (the way a chat bridge relays a
person's line). It runs at once, also while a turn runs (with or without
`streamingBehavior`), never reaches the model, and answers in one
`command_output` line, which `sendUserInput` also returns as `output`:

- `/live on`: `Live call open: <provider>, voice <voice>.` (no voice on
  GPT-Live's API: `Live call open: openai.`); while a call is starting or
  open, `A live call is already starting|open (since <UTC time>).`; on a
  failure (dictation running, the session changing, no credential, the
  server's refusal, a stop while it connects), `Live call did not start: <reason>`.
- `/live off`: `Live call ended.`, or `No live call is open.`
- `/live status` (or a bare `/live`): `Live call starting|open since <UTC time>:
  <provider>, voice <voice>, microphone on|muted.` (no voice part on GPT-Live's
  API), or `No live call is open.`

A call can take a while to connect. A `prompt` frame's `/live on` therefore
runs in the background: its response (`agentInvoked: false`) comes at once, and
the one-line answer follows as a `command_output` when the start ends, so the
input queue stays free meanwhile. `/live off` or `abort` sent while the call
connects stops it at once: the pending session request is cancelled, the start
answers `Live call did not start: The live call was stopped while it
connected`, and the call ends clean (`live_end` with no `error`), as the stop of
an open call does. The same holds for `live_stop` during a `live_start`. Through
`sendUserInput` the call `/live on` returns when the start ends, with that line
as `output`.

The live frames above are sent as for `live_start`. The checks `live_start`
makes (dictation, a session change or shutdown) apply to `/live on` too. ACP,
print mode and subagents run no live session and answer `/live` as not
available, and ACP clients are not offered `/live`; the interactive terminal's
`/live` opens its own live view.

### API billing (`live.provider: openai`)

Live sessions run on Codex with the session's ChatGPT (Codex) sign-in. With
`live.provider: openai` (or `OMP_LIVE_PROVIDER=openai`, which takes precedence
over `live.provider` in the settings files) every live session
(`/live`, `live_start`, `live_connect`, extension `startLive`) runs GPT-Live
(`gpt-live-1.1`) on OpenAI's API instead, billed to the key of the `openai`
provider: the key omp uses for any OpenAI model (a stored key, `apiKey` in
`models.yml`, else `OPENAI_API_KEY`), sent to the provider's `baseUrl` from
`models.yml`, else `https://api.openai.com/v1`. A model gateway that serves
GPT-Live there works the same way.

1. `POST {base}/live/sessions` with `Authorization: Bearer <key>` and
   `{ "session": { "model": "gpt-live-1.1", "instructions", "delegation": { "type": "client" } }, "transport": { "type": "webrtc", "sdp": <offer> } }`,
   answered by `201 { "session": { "id" }, "transport": { "sdp" } }`. No Codex
   header is sent and no redirect is followed.
2. A WebSocket at `{base as ws(s)}/live/sessions/{id}/attach` with the same
   bearer carries the call's events and omp's messages.

The key goes nowhere else. Where the server's text could repeat it (a redirect's
`Location`, an error body or `error` event, the sideband's close reason, a
session id in the attach URL), every error and log line has `[key]` instead.

The rest of the call is the same as on Codex. GPT-Live's delegation event names
no task text, only its `offset_ms` on the session timeline, so its turn is the
user's transcribed words before that offset (at most the minute before it), under
a line saying they are speech-to-text that can hold recognition errors and speech
that was not a request. GPT-Live can send a delegation before the transcript of
the words that led to it, so a delegation goes once the user's transcript has
reached its offset, or after 1 s with the words that have arrived; the voice's
transcript does not release it. A user's word that arrives for a delegation
already handed over is logged, not given to the next one. A delegation is never
dropped: with no words, its turn says none were transcribed. A turn's progress
goes to the call as `session.thinking.append` (not spoken) and its final reply
as `session.commentary.append` (spoken), both with the delegation's
`delegation_id`. omp sends no context outside a delegation
(`session.context.append` on Codex). Each message carries an `event_id`; a
GPT-Live `error` that names the spoken reply ends the call with that error, as a
failed send does on Codex. One that names a progress note is logged and the call
stays open, since the user never hears a progress note; any other `error` is
logged too. The session id is opaque: any id but `.` and `..` is accepted and
percent-encoded into the attach path. No voice is sent, so GPT-Live uses its
default; `live.voice` names Codex voices only.

A user's transcript delta without `start_ms` and `end_ms` has no place on the
timeline. It joins the turn of the next delegation handed over, after the words
that have one, if it came within the minute before. It cannot show that the
user's transcript has reached an offset, so a delegation waiting on such words
alone goes after 1 s.

What the server sends is bounded: omp reads at most 256 KiB of the session
response, ends a transcript line that would pass 8,192 characters and begins a
new one (a longer delta is split, its latest characters filling the last
piece), and keeps for a turn at most the latest 8,192 characters of the user's
words with timing, and as many of those without. It logs the words it drops.

## Dictation Sub-Protocol

Draft-only dictation captures from the machine's microphone using the session's
configured `modelRoles.dictation` speech-to-text engine and `stt.language`.
It requires `stt.enabled: true`; when disabled, start fails before opening the
microphone or initializing a speech model. It does not submit a prompt,
interpret speech submit triggers, or play audio.
Live voice and dictation are mutually exclusive, including while either starts
or stops.

- `{ id?, type: "dictation_start", captureId: string }` starts a capture and responds when recording. `captureId` must be a non-blank string of at most 128 UTF-16 code units; the host must choose a unique ID for each capture.
- `{ id?, type: "dictation_stop" }` stops the microphone and flushes transcription, then responds with `data: { text: string }`. With no capture it succeeds with empty text. A failure returns an error response.

Bundled clients allow 600 seconds for both dictation commands: start may need to download and load a cold speech model, and stop may need to finish a slow local or cloud transcription flush. The TypeScript `RpcClient.dictationStart(captureId, timeoutMs)` and `RpcClient.dictationStop(timeoutMs)` accept caller-selected deadlines in milliseconds. A client timeout only stops waiting; it does not cancel the server operation. Send `dictation_stop` (or call `dictationStop()`) to cancel a pending start or stop an active capture, and keep the `dictation_end` subscription active to receive a flush result that arrives after a request deadline.

Stop can be sent while start is pending: it cancels the start, waits for the
microphone to close, and causes the pending start to fail. The terminal frame
may arrive before either response, so subscribe before starting and correlate
by `captureId` rather than response order.

These unsolicited frames bypass `set_event_filter`:

- `{ type: "dictation_state", captureId, state: "starting" | "recording" | "transcribing" }`
- `{ type: "dictation_transcript", captureId, text }` — full accumulated preview; replace the prior preview for this capture rather than appending it.
- `{ type: "dictation_end", captureId, text, error? }` — exactly one terminal frame for a started capture, with its accumulated result and an optional error. The stop result and terminal frame describe the same text; insert it only once into the draft that initiated the capture.

Session changes stop and flush dictation before changing sessions, including
extension-initiated transitions. A transcription failure is reported in the
terminal frame but does not veto the session change once capture has been
released. On stdin EOF, RPC output failure, or process shutdown, active capture
is disposed and the microphone is closed without waiting for transcription.

## Host URI Sub-Protocol

RPC hosts can also own custom URL schemes (virtual files). After
`set_host_uri_schemes`, every read of `<scheme>://…` and write of
`<scheme>://…` (when registered as `writable`) is bounced back to the host
over the same transport.

### Outbound request

When a session tool resolves a host-owned URL, RPC mode emits:

```json
{
	"type": "host_uri_request",
	"id": "uri_1",
	"operation": "read",
	"url": "db://users/42"
}
```

Writes look the same with `"operation": "write"` and an additional
`"content": "..."` field carrying the full replacement text.

If the request is later aborted (caller cancels, session ends), RPC mode
emits:

```json
{
	"type": "host_uri_cancel",
	"id": "uri_cancel_1",
	"targetId": "uri_1"
}
```

### Inbound result

For successful reads:

```json
{
	"type": "host_uri_result",
	"id": "uri_1",
	"content": "id=42\nname=Alice\n",
	"contentType": "text/plain",
	"notes": ["fresh from cache"],
	"immutable": false
}
```

For successful writes, omit content:

```json
{ "type": "host_uri_result", "id": "uri_1" }
```

To reject the request, set `isError: true` and either populate `error` with
a message or fall back to `content` for textual error surfacing:

```json
{
	"type": "host_uri_result",
	"id": "uri_1",
	"isError": true,
	"error": "row 42 not found"
}
```

### Constraints

- The agent's `edit` tool does not target host URIs. Hosts that want to
  mutate virtual files expose `write` and let the model use the `write` tool
  with replacement content.
- Schemes are global to the process; `set_host_uri_schemes` replaces the
  previous set, unregistering anything not in the new list.
- Schemes are normalized to lowercase before registration.
- Send `content` for successful reads; the current bridge treats an omitted
  value as an empty string. `contentType` defaults to `text/plain` and its
  declared values are `"text/plain"`, `"text/markdown"`, or `"application/json"`.
  A result-level `immutable` overrides the registered scheme's value for that read.

## Error Model and Recoverability

### Command-level failures

Failures are `success: false` with string `error`.

```json
{
	"id": "req_2",
	"type": "response",
	"command": "set_model",
	"success": false,
	"error": "Model not found: provider/model"
}
```

### Recoverability expectations

- Most command failures are recoverable; process remains alive.
- Malformed JSONL / parse-loop exceptions emit a `parse` error response and continue reading subsequent lines.
- Empty `set_session_name` is rejected (`Session name cannot be empty`).
- Extension UI responses and valid host-tool/host-URI updates/results with unknown `id` are ignored. These side-channel frames do not receive command response frames.
- Normal termination occurs on stdin close or extension-triggered shutdown. Output/spool failures and unrecovered session-persistence failures are fatal.
- Session-persistence errors emit an unfiltered `{ type: "notice", level: "error", message, source: "session-persistence" }` frame and a stderr mirror. A recovered failure can still shut down normally; a failure still latched during disposal exits with code `1` after draining stdout.

## Compact Command Flows

### 1) Prompt and stream

stdin:

```json
{ "id": "req_1", "type": "prompt", "message": "Summarize this repo" }
```

stdout sequence (simplified; message contents omitted):

```json
{ "id": "req_1", "type": "response", "command": "prompt", "success": true }
{ "type": "agent_start" }
{ "type": "message_update", "messageId": "msg-2", "assistantMessageEvent": { "type": "text_delta", "delta": "..." }, "message": { "role": "assistant", "content": [] } }
{ "type": "agent_end", "messages": [], "isTerminal": true, "yielded": true }
{ "type": "prompt_result", "id": "req_1", "agentInvoked": true, "status": "completed", "sessionSettled": true }
{ "type": "session_settled" }
```

### 2) Prompt during streaming with explicit queue policy

stdin:

```json
{
	"id": "req_2",
	"type": "prompt",
	"message": "Also include risks",
	"streamingBehavior": "followUp"
}
```

### 3) Inspect and tune queue behavior

stdin:

```json
{ "id": "q1", "type": "get_state" }
{ "id": "q2", "type": "set_steering_mode", "mode": "all" }
{ "id": "q3", "type": "set_interrupt_mode", "mode": "wait" }
```

### 4) Extension UI round trip

stdout:

```json
{
	"type": "extension_ui_request",
	"id": "ui_7",
	"method": "input",
	"title": "Branch name",
	"placeholder": "feature/...",
	"secret": false
}
```

stdin:

```json
{ "type": "extension_ui_response", "id": "ui_7", "value": "feature/rpc-host" }
```

## Client libraries

### Wire schema and generated clients

`packages/coding-agent/src/modes/rpc/wire` describes every command (parameters,
success `data`, nullability, timeouts), every unsolicited frame, and every shared
type as omptype schemas. `bun run gen:rpc` emits:

- `rpc-wire.schema.json`: a JSON Schema 2020-12 bundle plus an `x-rpc` section:
  the command table, the stdout frame union (`serverFrame`: responses, host
  requests, notifications), the notification and session-event unions, and the
  host-to-server frame union (`inbound`). It is the language-neutral input for
  client generators, with these decoder rules:
   - objects marked `"x-open": true` are open records (messages, content, usage,
     assistant streaming events): decoders check the `role`/`type` discriminator
     and keep every key, so persisted messages missing newer fields still decode;
   - a property `default` is the value decoders substitute when an older server
     omits the field;
   - string enums are closed: an unknown value fails the frame, which clients then
     surface as an unknown notification instead of stopping;
   - `x-unknown-fallback` on a property (a subagent's forwarded event) degrades a
     value that fails to decode to an unknown notification without failing its
     frame, and `x-scalar-or-array` marks an array older servers sent as a bare
     scalar.
- `rpc-wire.generated.ts`: the wire types in TypeScript.
- `sdk/python/omp-rpc/src/omp_rpc/_wire.py`: Python types, decoders, command methods,
  and frame listeners for the `omp-rpc` package.
- `sdk/rust/omp-rpc/src/wire.rs`: Rust serde types, frame decoders, and a `Command`
  trait implemented by one params struct per command (crate `omp-rpc`).
- `sdk/go/omp-rpc/wire.go`: Go types, frame decoders, and one `Commands` method per
  command (module `github.com/can1357/oh-my-pi/sdk/go/omp-rpc`).

The Rust and Go packages ship hand-written process transports on top of the
generated types: they negotiate v2 and reassemble chunks, page message history,
wait for a prompt's `prompt_result` (`prompt_and_wait` / `PromptAndWait`), and serve
host-owned tools and URI schemes. Their READMEs cover the APIs.

`packages/coding-agent/test/rpc-wire` fails when a committed output is stale, and
type-checks the generated TypeScript against `rpc-types.ts` and the internal types
behind it: a new command, command parameter, event, event field, or enum value on
the server breaks `bun check` until the schema covers it.

### TypeScript helper

`packages/coding-agent/src/modes/rpc/rpc-client.ts` is a convenience wrapper, not the protocol definition.

Current helper characteristics:

- Spawns `bun <cliPath> --mode rpc` by default (`cliPath` defaults to `dist/cli.js`). A `command` argv prefix receives generated agent arguments; a command builder returns complete argv. A custom `spawn` transport takes precedence.
- Correlates responses by generated `req_<n>` ids, negotiates v2, reassembles chunks, and pages message history
- Dispatches recognized core `AgentEvent` types through `onEvent()` and recognized session events through `onSessionEvent()`; the raw server stream can include additional event types. `onEvent()` carries no session-specific event: no `notice`, model, thinking level, compaction, retry or queue event. The transition methods (`newSession()`, `switchSession()`, `openSession()`, `branch()`, `fork()`, `navigateTree()`, `handoff()`) return the steps that failed after the transition committed in `failuresAfterCommit`; no listener receives them.
- Exposes `onPromptResult()`, `onSessionSettled()`, command-availability and subagent listeners, plus extension UI requests
- Supports host-owned custom tools via `setCustomTools()` and automatic handling of `host_tool_call` / `host_tool_cancel`
- Drives live voice sessions with `liveStart()`, `liveStop()`, `liveMute()`, and delivers live frames through `onLive()`
- Drives draft-only speech input with `dictationStart(captureId)`, `dictationStop()`, and `onDictation()`
- `promptAndWait()` waits for that prompt's result (or synchronous local completion); `waitForSettled()` also waits for session quiescence. `waitForIdle()` and `collectEvents()` stop at the next `agent_end`, including a non-terminal one, and are not settle barriers.
- Wraps common protocol commands including OAuth `getLoginProviders()` / `login(...)` and `getLogoutAccounts(...)` / `logout(...)`; use raw protocol frames for unwrapped surfaces such as host-URI registration or delta-only message updates.

### Python package

The bundled [`omp-rpc`](../sdk/python/omp-rpc/pyproject.toml) distribution provides the process-backed Python client. Its import package is `omp_rpc`; the package API, typed commands and events, host-tool/host-URI helpers, and orchestration examples are maintained in the [`omp-rpc` README](../sdk/python/omp-rpc/README.md).

```python
from omp_rpc import RpcClient

with RpcClient(provider="anthropic", model="claude-sonnet-4-5") as client:
    state = client.get_state()
    turn = client.prompt_and_wait("Reply with just the word hello")
    print(turn.require_assistant_text())
```

By default, `RpcClient` starts `omp --mode rpc`; pass `command=[...]` to own the exact child command. It handles request correlation, typed notifications, v2 negotiation and chunk reassembly, message pagination, extension UI (including the opt-in `ask` dialog), and host-owned tools and URI schemes. Its command methods and `on_<frame type>` listeners are generated from the wire schema, so it wraps every command above; the `messageUpdates: "delta"` projection stays raw-protocol only. The Python package owns that client API and process lifecycle; this document and `rpc-types.ts` remain the canonical wire contract. Use raw protocol frames when a client library does not wrap the surface you need.
