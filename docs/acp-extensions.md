# ACP extensions

`omp acp` serves the Agent Client Protocol (ACP) over stdio. This page describes what it adds for a client that wants to control the agent fully: turn reports, sessions opened under a chosen ID, directory or model, two methods that shorten a session, and typed errors. All of it is in `_omp/` methods, `_meta` fields and the `data` of errors. A client that does not use them can ignore them.

Automatic compaction has its own notifications; see [Compaction](./compaction.md#acp-notifications).

Implementation: `packages/coding-agent/src/modes/acp/acp-agent.ts`, and `acp-event-mapper.ts` beside it for [long messages](#long-messages).

## Capability

A client asks for turn reports in `initialize`:

```json
{ "clientCapabilities": { "_meta": { "omp": { "turnReports": true, "agentTurns": true } } } }
```

| Flag          | Effect                                                                                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `turnReports` | omp sends `_omp/turn/start` and `_omp/turn/end` for each turn, and puts a [turn error](#turn-errors) in `_meta.omp.error` of the answer to `session/prompt`. |
| `agentTurns`  | The turns that omp starts by itself run, and their `session/update` notifications are sent. Needs `turnReports`.                                             |

`_meta.omp` of the answer holds both flags as granted, each `true` or `false`. Only the value `true` asks for a flag, and flags omp does not know are left out. When the client sent `_meta.omp` and the answer has none, that version of omp has neither feature.

`agentTurns` without `turnReports` fails `initialize` with `-32602`: ACP has no update that says a turn began without a prompt, so the client could not tell that one is running.

Without `agentTurns`, an extension's message that asks for a turn and the result of a background job wait for the next `session/prompt`. A message from another agent still starts a turn. Its updates are not sent, but with `turnReports` its start and end are.

## Turn reports

A session has one open turn at a time. `_omp/turn/start` goes out before the messages and tool calls of the turn, and `_omp/turn/end` after them. The end of a client's turn goes out before the answer to its `session/prompt`.

- A prompt can take several model runs. It is still one turn.
- A prompt that runs no model, such as most slash commands, has no turn report.
- A slash command can be answered while a run that it started goes on. That turn ends later, and keeps `origin: "client"`.
- While a turn with `origin: "agent"` runs, a `session/prompt` for the model is refused as `session_busy`, and nothing of it is kept. A slash command that runs no model is still answered. `session/cancel` stops such a turn.

### `_omp/turn/start`

| Field       | Value                                                                                                                          |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `sessionId` | The session.                                                                                                                   |
| `turnId`    | A UUID that the start and the end of the turn share.                                                                           |
| `origin`    | `"client"` for a `session/prompt`, `"agent"` for a turn that omp started.                                                      |
| `startedAt` | Unix time in milliseconds.                                                                                                     |
| `cause`     | What started the turn, see below. Absent when omp cannot tell, for example when the turn was stopped before its first message. |
| `model`     | `{ provider, id, name }` of the model the session is set to. Absent when no model is set.                                      |

| `cause`         | The turn was started by                                      |
| --------------- | ------------------------------------------------------------ |
| `"prompt"`      | `session/prompt`. Every turn with `origin: "client"` has it. |
| `"message"`     | A message from an extension, or a queued one.                |
| `"asyncJob"`    | The result of a background job.                              |
| `"sessionStop"` | A `session_stop` extension handler that asked omp to go on.  |
| `"wake"`        | A message from another agent.                                |

### `_omp/turn/end`

| Field                           | Value                                                                                                                                                                                                |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessionId`, `turnId`, `origin` | As in the start.                                                                                                                                                                                     |
| `endedAt`                       | Unix time in milliseconds.                                                                                                                                                                           |
| `stopReason`                    | `"end_turn"`, `"cancelled"`, `"max_tokens"` or `"refusal"`.                                                                                                                                          |
| `willContinue`                  | `true` when more work is owed: omp goes on by itself, or a background job still runs. Otherwise absent.                                                                                              |
| `awaitingAsyncWork`             | `true`, beside `willContinue`, when only the result of a background job can bring the next turn. A job that is cancelled brings none. Otherwise absent.                                              |
| `error`                         | The [turn error](#turn-errors). Absent after a clean end.                                                                                                                                            |
| `answeredBy`                    | `{ provider, id }` of the model that gave the last reply that did not fail. A fallback answers under its own name, so this can differ from `model` in the start. Absent when there is no such reply. |
| `models`                        | One `{ provider, id, calls }` for each model that replied. `calls` counts its replies in this turn without the failed ones. Absent when there are none.                                              |

The end is a summary and never holds the conversation.

### Turn errors

`error` of `_omp/turn/end` and `_meta.omp.error` of the answer to `session/prompt` have the same fields:

| Field               | Value                                                                        |
| ------------------- | ---------------------------------------------------------------------------- |
| `kind`              | Why the turn did not end cleanly, see below.                                 |
| `message`           | A text for a person, cut after 8,192 characters.                             |
| `status`            | The HTTP status that the provider answered with. Absent when there was none. |
| `provider`, `model` | The provider and the model whose request failed.                             |
| `retryable`         | `true` when the same request may succeed later.                              |

`status`, `provider`, `model` and `retryable` come only with the kinds `"provider"` and `"refusal"`.

| `kind`       | Meaning                                                                            | `stopReason`   |
| ------------ | ---------------------------------------------------------------------------------- | -------------- |
| `"provider"` | The model request failed.                                                          | `"end_turn"`   |
| `"refusal"`  | The model or its provider declined to answer.                                      | `"refusal"`    |
| `"aborted"`  | The turn was stopped.                                                              | `"cancelled"`  |
| `"length"`   | The reply reached its output token limit.                                          | `"max_tokens"` |
| `"internal"` | omp failed. `session/prompt` is answered with a JSON-RPC error, not with a result. | `"end_turn"`   |

A failed model request ends as `"end_turn"`. Read `error`, not `stopReason`, to tell whether a turn succeeded.

## Opening a session

`session/new` takes `_meta.omp.sessionId`, a lowercase UUID, and opens the session under that ID, so that a client can record the ID before the agent starts. Any other value is refused with `-32602`, and an ID that is taken with one of the [reasons below](#errors). It is also refused with `-32602` while `--session-dir` or `PI_CODING_AGENT_SESSION_DIR` is set, because no ACP request finds a session that is stored there.

`session/load` and `session/resume` open a stored session in the `cwd` that the request names, also when the session was stored for another directory. They take `_meta.omp.model`, a `provider/id`:

- The session opens under that model instead of its saved one, and saves it.
- A session that is already open switches to it.
- A model that omp does not have is refused with `-32602` and `data.model`. The session does not open under another one.

A session that is already open stays in its directory: a request that names another one fails.

The session file stays with the directory it was stored for. So `session/list` with the new directory as `cwd` does **not** show a session that was resumed there. `session/list` without a `cwd`, or with the directory the session was stored for, shows it, and gives that directory as its `cwd`.

## Shortening a session

`_omp/session/compact` and `_omp/session/handoff` replace older conversation with a summary. Both take `sessionId` and optional `instructions`, a text that says what the summary must keep. The session keeps its ID, `session/cancel` stops either one, and neither is reported as a turn.

`_omp/session/compact` answers with a result, also when it did not compact:

| Field                         | Value                                                                                                            |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `ok`                          | `true` only when the conversation was compacted.                                                                 |
| `tokensBefore`, `tokensAfter` | Estimated context tokens before and after the request. Absent when the context window of the model is not known. |
| `skipped`                     | `true` when there was nothing to compact. Otherwise absent.                                                      |
| `error`                       | `{ reason, message }` when `ok` is `false`.                                                                      |

| `error.reason`         | Meaning                                                        | What to do                        |
| ---------------------- | -------------------------------------------------------------- | --------------------------------- |
| `"session_busy"`       | A turn, a compaction or a hand-off is in progress. It goes on. | Wait for its end, then ask again. |
| `"nothing_to_compact"` | The conversation is too short, or was only just compacted.     | Nothing.                          |
| `"cancelled"`          | `session/cancel` or an extension stopped it.                   | Ask again if you still want it.   |
| `"failed"`             | It failed. `message` says why.                                 | Show `message`.                   |

`_omp/session/handoff` lets the model write a hand-off document, and answers `{ document }` with the text that now stands in for the older conversation. When there is no document it answers with a JSON-RPC error: `session_busy`, `cancelled` or `handoff_failed`.

## Errors

`data.reason` of a JSON-RPC error names a failure that a client can act on:

| `data.reason`            | Code     | Answer to                                                                                                         | Meaning                                                                                      | What to do                                                                                           |
| ------------------------ | -------- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `unknown_session`        | `-32002` | `session/load`, `session/resume`, `session/fork`                                                                  | omp has no such session.                                                                     | Start a new session.                                                                                 |
| `unknown_session`        | `-32002` | `session/prompt`, `session/set_mode`, `session/set_config_option`, `_omp/session/compact`, `_omp/session/handoff` | The session is not open in this agent.                                                       | Open it with `session/resume` or `session/load`.                                                     |
| `session_unreadable`     | `-32603` | `session/load`, `session/resume`, `session/new` with an ID, `session/fork` of an emptied file                     | The session is stored, but its file is damaged. The file is left as it is.                   | Show the message, which names the file. Do not try again. A new session needs another ID.            |
| `model_unavailable`      | `-32603` | `session/load`, `session/resume`                                                                                  | The session is whole, but omp cannot use its saved model, `data.model`.                      | Ask again with another model in `_meta.omp.model`.                                                   |
| `session_exists`         | `-32602` | `session/new` with an ID                                                                                          | A stored session has the ID, or another request is opening one under it.                     | Open that session with `session/resume` or `session/load`, or choose another ID.                     |
| `session_open_elsewhere` | `-32603` | `session/new` with an ID                                                                                          | Another running omp process has a session open under the ID.                                 | Ask again after that process has exited, or choose another ID.                                       |
| `session_busy`           | `-32003` | `session/prompt`, `_omp/session/handoff`                                                                          | Work that this request cannot join is in progress. It goes on.                               | Wait for its end, for example for `_omp/turn/end`, or stop it with `session/cancel`. Then ask again. |
| `cancelled`              | `-32800` | `_omp/session/handoff`                                                                                            | `session/cancel` stopped the hand-off.                                                       | Ask again if you still want it.                                                                      |
| `handoff_failed`         | `-32603` | `_omp/session/handoff`                                                                                            | There was nothing to hand off, or the document could not be written. The message says which. | Show the message.                                                                                    |

Every reason down to `session_open_elsewhere` comes with the session ID in `data.uri`. Any other failure has no `data.reason`. `-32602` without one means that the request itself is wrong: correct it before you ask again.

Two methods answer in their own way for a session that is not open: `session/close` succeeds, and `_session/steering` answers `-32602`.

## Long messages

No `session/update` or `session/request_permission` takes more than 4 MiB (4,194,304 bytes) on the wire. A longer message text goes out whole, as several chunks with the same `messageId`. Anything else is cut: `rawOutput` and `rawInput` first, and the `content` that an editor shows last. The model still gets all of it.

`_meta["omp/wireTruncated"]` of the update, or of the `toolCall` of a permission request, says what was cut:

| Field           | Value                                                                                                                                                                                                                              |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `limit`         | The most bytes one message takes: `4194304`.                                                                                                                                                                                       |
| `originalBytes` | The size of the whole update, or tool call, as JSON.                                                                                                                                                                               |
| `parts`         | One `{ path, bytes }` for each cut. `path` starts at the update or the tool call, for example `rawOutput.content[0].text`, and `bytes` is the size of what stood there. A long text keeps its beginning; other values are dropped. |
