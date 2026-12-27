# Autonomous Memory

omp supports five memory modes. Memory is disabled by default; select one backend via `/settings` or `config.yml`:

| `memory.backend` | Storage and behavior                                                                               | Guide                                                   |
| ---------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `off`            | No memory backend                                                                                  | —                                                       |
| `local`          | Project-scoped summaries and lessons generated from persisted sessions                             | This page                                               |
| `hindsight`      | Remote, bank-scoped Hindsight memory                                                               | [Hindsight](#hindsight-remote-backend)                  |
| `mnemopi`        | Local Mnemopi SQLite memory                                                                        | [Mnemopi memory backend](./mnemosyne-memory-backend.md) |
| `sharpshooter`   | Friction-gated project decision files (architecture/product/style), consolidated in the background | [Sharpshooter](#sharpshooter-backend)                   |

Enable the local summary pipeline:

```yaml
memory:
   backend: local
```

## Usage

### What gets injected

At session start, if a consolidated summary or manually captured lesson exists for the current project, it is injected into the system prompt as a **Memory Guidance** block. The summary and lessons share `memories.summaryInjectionTokenLimit`.

If startup consolidation finishes after the first prompt build, the session takes the new summary only while no request has used its system prompt yet and, when its transcript already held messages as the startup began (a resumed session), only once that transcript holds none (after a `/tree` move to its start or a `/clear`); otherwise the summary waits for the next session. It also waits for the next session after a `/tree` move to the start of a long session that a resume read only from its newest compaction on, while the stored system prompt of that transcript still waits to be restored ([session](./session.md)): taking the summary there would change the prompt the resumed branch goes on with. Advisors get a memory change at the same moment the session's system prompt does: a change the session holds back to keep its prompt cache reaches them only when it enters that prompt, and one that leaves the prompt's text as it is, such as a clear under a host's fixed prompt, reaches them at once. Captured lessons remain pinned to the initial snapshot, so a concurrent `learn` call still affects only later sessions.

A running session follows a `memory.backend` switch by starting the selected backend and swapping its tools and its system prompt section in, and an edit of the selected backend's own settings as that backend takes it: a `mnemopi.*` edit starts Mnemopi again the same way; a `hindsight.*` edit that changes Hindsight's resolved configuration or bank installs a fresh Hindsight state, which recalls afresh, and rebuilds the system prompt without the old recall (one that sets or clears `hindsight.apiUrl` starts or stops Hindsight as a switch does, and one that changes neither does nothing, as does one that only respells the server the client reaches, a scheme or host in capitals, a default port or a trailing slash, or adds whitespace around the token); Sharpshooter reads its own settings at each extraction and scheduler tick, so only an edit of `sharpshooter.injectionTokenLimit` rebuilds the system prompt, and no `sharpshooter.*` edit swaps its tools. The summary snapshot stays as read, and each prompt rebuild cuts it to the current `memories.summaryInjectionTokenLimit`. On a model that binds its thinking to the cached prompt (such as Claude Opus 5.5), the tool swap and the rebuild are held like any other settings change ([config usage](./config-usage.md)): the tools and the system prompt stay as sent for at most five minutes, a memory tool the new backend lacks stays listed but its calls are refused (a direct call, a bash tool-command call or `--help` request, a Cursor bridge call and a call from an eval cell included, all before any approval prompt), a new one is available after the rebuild, and a hidden note names each changed setting, an edit made while the backend was not selected included; a switch back names the memory tools that run again, or no longer come with the rebuild, and a process that resumes the session while it still sends the held prompt names the switch at its first request, even when the first process exited before telling the model, and names a switch back made before the restart the same way once the first process told the model of the switch, even when its own system prompt is the held one. A switch back whose hold ends before a note of it goes out (the held rebuild comes due before the next request, or a resumed process no longer sends the held prompt) is named at the next request all the same, with the memory tools that run again. A Hindsight state such a switch or edit installs loads the bank's mental models in the background (`hindsight.mentalModelsEnabled`); the prompt rebuild that load makes when it finishes is part of the held change, so the mental models go out with it, and with no held change the load rebuilds the prompt at once.

- Treat memory as heuristic context — useful for process and prior decisions, not authoritative on current repo state.
- Cite the memory artifact path when memory changes the plan, and pair it with current-repo evidence before acting.
- Prefer repo state and user instruction when they conflict with memory; treat conflicting memory as stale.

### Memory after a partial resume

Hindsight and Mnemopi read the older turns a recall or retain needs through the compaction record's memory reader. These reads do not insert older entries into the running session while a turn appends messages.

An unavailable older body is reported. A recall that cannot read its older transcript does not write a recall entry or consume the first-turn recall slot, and the current turn continues. A retain that cannot read its older transcript leaves its position unchanged, so a later successful retain includes the unsent turns. This read-failure behavior does not change how Hindsight handles a write that its server refuses.

If a record's stored ranges, entry ids or body digests disagree with the transcript, the memory operation still reports the defect with the warning "Session memory window disagrees with transcript" and reads the complete transcript into a temporary snapshot. It does not permanently refuse memory or splice that snapshot into the running session. A read the record's bound does not cover by design, such as a Hindsight `append` first write of a new scope under a larger `retainEveryNTurns` than the record's, also reads the complete transcript once, but it is no defect: it is logged at info as "Session memory window past the record's bound: planned whole read", with its reason. Changed record admission, unavailable exact-range capability and an exceeded read-byte limit each log an info message describing that cause, with the reason. These memory messages remain unchanged; stored-prompt operations share the window reader but use their explicit operation label instead of "memory". All these window fallbacks still count in `SessionManager.historyFallbacks` under refusal reasons, not operation labels; the byte-limit reason includes the label where constructed. Only transcript-integrity failures use the disagreement warning.

Hindsight's default `full-session` mode needs every message for its first retain after a partial resume. It reads the full transcript into its own operation, then validates and extends its existing transcript cache on later retains. This first full-session read is not a bounded window read. The cache is kept by the session, the read of it, and the newest entry it covers, by id and file order, so a later retain extends it after a compaction in the same process too, from the messages the session holds. The full transcript is read again only when the cache no longer matches: another session, a conversation reset, a reload of the file, an entry removed or inserted before that newest entry, a covered message rewritten in place (even if a later compaction leaves it before the messages the session holds), or a compaction whose record no longer holds every entry after that newest entry. A patch of tool-result text alone leaves this cache valid, since `full-session` mode does not retain tool results. A failed read of that full transcript, or a failed send, is logged as it is for a session that holds every message (`Hindsight: auto-retain failed`, or `Hindsight: forced retain failed` for `/memory enqueue`, which still completes): it moves neither the cache nor the retain position, a retain requested meanwhile still runs after it, and the next retain reads the full transcript again.

### Reading memory artifacts

The agent can read memory files directly using `memory://` URLs with the `read` tool:

| URL                                    | Content                                                                                                                                  |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `memory://root`                        | Compact summary injected at startup                                                                                                      |
| `memory://root/MEMORY.md`              | Full long-term memory document                                                                                                           |
| `memory://root/learned.md`             | Lessons captured by the `learn` tool                                                                                                     |
| `memory://root/skills/<name>/SKILL.md` | A generated skill playbook                                                                                                               |
| `memory://<memory-id>`                 | Full Mnemopi memory row (working or episodic) with a YAML frontmatter metadata header; only available when `memory.backend` is `mnemopi` |

The `memory://<memory-id>` form returns the full stored row rather than the clipped recall preview (recall content that exceeds the preview cap ends with a trailing `…`); agents are instructed to read it before any `memory_edit update`.

The `memory://root[/…]` rows are file-backed and only exist with `memory.backend: local`, which populates the on-disk memory root via the consolidation pipeline. Under `hindsight` or `mnemopi` the root is never written, so those URLs do not resolve — use `recall`/`reflect` (and `read memory://<memory-id>` on `mnemopi`) instead.

### `/memory` slash command

| Subcommand            | Effect                                                                                                                   |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `view`                | Show the current backend injection payload                                                                               |
| `stats`               | Show backend-specific memory statistics, when supported                                                                  |
| `diagnose`            | Show backend-specific diagnostics, when supported                                                                        |
| `queue`               | Show pending memory deltas awaiting consolidation                                                                        |
| `sync`                | Run memory consolidation now                                                                                             |
| `clear` / `reset`     | Delete active backend memory data/artifacts                                                                              |
| `enqueue` / `rebuild` | Force consolidation/retention work for the active backend                                                                |
| `mm …`                | Hindsight mental-model maintenance (`list`/`show`/`refresh`/`history`/`seed`/`delete`/`reload`); unsupported in ACP mode |

### Capturing lessons

Enable `autolearn.enabled` to make the `learn` tool available:

```yaml
autolearn:
   enabled: true
```

A `learn` call (or `manage_skill`) may also create or update a managed skill under `~/.omp/agent/managed-skills`, stamped with the sessions and projects it was learned from. Review them with `/skills learned`; delete one with `/skills forget <name>`.

With the local backend active, `learn` saves explicit durable lessons to the project's `learned.md`. Lessons are newest-first, deduplicated, secret-redacted, capped at 100 entries, and injected starting with the next session; a `learn` call does not mutate the active session's prompt-cache prefix. Each lesson's content is capped at 2,000 characters and optional context at 400 characters. Structured memory search, `recall`, `retain`, `reflect`, and `memory_edit` are not available for the local backend.

## How it works

Local summary memories are built by a background pipeline that runs at startup; `/memory enqueue` marks consolidation work that the next startup picks up. The pipeline is skipped for subagents and for sessions that are not persisted to a session file.

**Phase 1 — per-session extraction:** For each past session that has changed since it was last processed, a model reads the session history and extracts durable signal: technical decisions, constraints, resolved failures, recurring workflows. Sessions that are too recent, too old, currently active, or beyond the configured scan/age limits are skipped. Each extraction produces a raw memory block and a short synopsis for that session. A past session is known by the id and cwd of its header as stored, the first session line after an optional title line, read from its stored head and from its whole stored text when that line runs past the first 64 KiB; on SQL and Redis storage the title slot shown over its first 256 bytes never names it. A file with no such header is known by its file name.

**Phase 2 — consolidation:** After extraction, a second model pass reads all per-session extractions and produces three generated outputs written to disk:

- `MEMORY.md` — a curated long-term memory document
- `memory_summary.md` — the compact text injected at session start
- `skills/` — reusable procedural playbooks, each in its own subdirectory

The separately maintained `learned.md` is not overwritten by consolidation.

Phase 2 uses a lease and heartbeat to prevent double-running when multiple processes start simultaneously. Stale skill directories from prior runs are pruned automatically.

Consolidated output is redacted for common secret/token patterns before `MEMORY.md`, `memory_summary.md`, or generated skills are written to disk.

### Extraction behavior

Memory extraction and consolidation behavior is driven by static prompt files in `packages/coding-agent/src/prompts/memories/`.

| File                      | Purpose                                          | Variables                                   |
| ------------------------- | ------------------------------------------------ | ------------------------------------------- |
| `stage_one_system.md`     | System prompt for per-session extraction         | —                                           |
| `stage_one_input.md`      | User-turn template wrapping session content      | `{{thread_id}}`, `{{response_items_json}}`  |
| `consolidation_system.md` | System prompt for cross-session consolidation    | —                                           |
| `consolidation.md`        | User-turn prompt for cross-session consolidation | `{{raw_memories}}`, `{{rollout_summaries}}` |
| `read-path.md`            | Memory guidance injected into live sessions      | `{{memory_summary}}`, `{{learned}}`         |

### Model selection

Memory piggybacks on the model role system.

| Phase                   | Role                                                                | Purpose                          |
| ----------------------- | ------------------------------------------------------------------- | -------------------------------- |
| Phase 1 (extraction)    | `default`                                                           | Per-session knowledge extraction |
| Phase 2 (consolidation) | `smol` (falls back to `default`, then current/first registry model) | Cross-session synthesis          |

If the requested memory role is not configured, memory model resolution falls back to the `default` role, then the active session model, then the first model in the registry.

## Configuration

| Setting                               | Default | Description                                                                                                                              |
| ------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `memory.backend`                      | `off`   | Select `local` for this pipeline; legacy `memories.enabled: true` is migrated to `memory.backend: local` when no explicit backend is set |
| `memories.maxRolloutAgeDays`          | `30`    | Sessions older than this are not processed                                                                                               |
| `memories.minRolloutIdleHours`        | `12`    | Sessions active more recently than this are skipped                                                                                      |
| `memories.maxRolloutsPerStartup`      | `64`    | Cap on sessions processed in a single startup                                                                                            |
| `memories.threadScanLimit`            | `300`   | Maximum recent session records scanned at startup                                                                                        |
| `memories.maxRawMemoriesForGlobal`    | `200`   | Maximum per-session extractions supplied to global consolidation                                                                         |
| `memories.stage1Concurrency`          | `8`     | Concurrent per-session extraction jobs                                                                                                   |
| `memories.stage1LeaseSeconds`         | `120`   | Extraction job lease duration                                                                                                            |
| `memories.stage1RetryDelaySeconds`    | `120`   | Delay before a failed extraction becomes claimable again                                                                                 |
| `memories.phase2LeaseSeconds`         | `180`   | Consolidation lease duration                                                                                                             |
| `memories.phase2RetryDelaySeconds`    | `180`   | Delay before failed consolidation is retried                                                                                             |
| `memories.phase2HeartbeatSeconds`     | `30`    | Consolidation lease heartbeat interval                                                                                                   |
| `memories.rolloutPayloadPercent`      | `0.7`   | Fraction of the selected model's context budget available to rollout payloads                                                            |
| `memories.phase1InputTokenLimit`      | `4000`  | Per-session extraction input cap                                                                                                         |
| `memories.fallbackTokenLimit`         | `16000` | Model token budget used when the model has no finite declared context window                                                             |
| `memories.summaryInjectionTokenLimit` | `5000`  | Shared approximate token cap for the summary and captured lessons injected into the system prompt                                        |

## Hindsight remote backend

Hindsight requires a reachable [Hindsight](https://hindsight.vectorize.io/) server. The default endpoint is `http://localhost:8888`; set a token when the server requires authentication:

```yaml
memory:
   backend: hindsight
hindsight:
   apiUrl: http://localhost:8888
   apiToken: ${HINDSIGHT_API_TOKEN}
```

`HINDSIGHT_*` environment variables override `hindsight.*` settings, which override built-in defaults. See the [complete Hindsight environment-variable table](./environment-variables.md#hindsight-memory-backend) for all supported overrides, accepted values, parsing rules, precedence, and defaults.

By default, Hindsight uses `per-project-tagged` scoping: writes go to a shared bank with a project tag, while recall includes project-tagged and untagged global memories. With `hindsight.globalScope: true` (off by default), `retain` and `learn` accept `scope: "global"` to write such an untagged memory, so a preference or lesson that holds everywhere reaches every project. Recall finds the global fact itself in every project. Per-project mental models refresh with strict project-tag matching, so they never include global memories; the untagged `user-preferences` model does. Consolidation may also fold a global fact into an existing project-tagged observation, so observation results in other projects can miss that consolidated form. A bank configuration that tags extracted facts (an `entity_labels` group with `tag: true`) adds a tag to every fact carrying such a label, and a global fact tagged that way no longer surfaces in other projects. `per-project` isolates each working-directory project in its own bank and does not offer `scope: "global"`; `global` uses one shared bank. An explicit `hindsight.bankId` selects the bank base. Changes to the bank ID, prefix, or scoping rebuild the primary session state so later operations use the new scope.

Both project-scoped modes name the project the same way: take the repository's primary checkout root (so every linked worktree of one repository resolves to the same directory), then lowercase its basename. A checkout at `~/code/General` therefore tags `project:general`. Tags are matched literally, so this fold is what keeps one repository in one memory scope no matter how the path is capitalised.

The primary session recalls on its first model turn (`hindsight.autoRecall: true`) and automatically retains completed conversation turns every three user turns by default. `/memory enqueue` flushes queued tool retains and forces retention of the current session. At agent end, the primary state schedules cadence-based retention and flushes the retain queue; session disposal drains that queue before releasing the state. Request failures and configured timeouts are logged and leave the coding session usable. A `full-session` retain that a session switch or a conversation reset (`/new`, `/clear`) overtakes sends its request as it built it, with the document id and `session_id` of the transcript it read, but its completion changes neither the transcript cache nor the retain position of the transcript the session follows now; one still reading the full transcript after a partial resume sends nothing. After an automatic recall fails, automatic recall pauses for `hindsight.recallCooldownMs` (default 1 minute, doubling with each further failure up to 30 minutes, or the configured first pause if longer), and `0` turns the pause off. The pause stays in memory through conversation resets and session switches that keep the same state; a new process or replacement state starts without one. Subagents alias the parent's client, bank, and scope for explicit `recall`, `retain`, and `reflect` calls, but do not run their own first-turn recall or automatic retention. A subagent shares the pause of the session state it started from.

The pause holds first-turn recall, later-turn recovery and compaction recall alike; its skip notice is shown only once per failure. A cancelled or superseded recall records no outcome, and a stale success cannot clear a newer failure's pause. Explicit `recall` tool calls neither wait for the pause nor end it.

`hindsight.retainMode` picks how transcripts are retained: `full-session` (default) upserts one document per session; `last-turn` sends each window of new messages as a document of its own; `append` keeps one document per session and bank scope and appends each window to it (`update_mode: append`). In `append` mode each tool call is sent as an `action` turn that names the tool and the files it changed or read, the pattern it searched, or the command it ran, never its output; each write is async with an `operation_id`, and a write waits until the document's earlier write is reported final, so writes never overtake each other. When the client cannot know what the document holds (an operation reported failed, `/memory enqueue`, or a bank with `store_document_text` off), it sends the document whole with `update_mode: replace`. The session file keeps the position, so a resume, `/clear`, a fork or a stop sends no message twice.

| Setting                           | Default        | Description                                                                                                                                                                                                                                                                                                               |
| --------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hindsight.retainMode`            | `full-session` | `full-session`, `last-turn` or `append`                                                                                                                                                                                                                                                                                   |
| `hindsight.retainMetadata`        | `{}`           | Append mode: a record of metadata key to source. A source is `env:<NAME>` (that environment variable), `repository` (the `origin` remote's `owner/name`) or `commit` (the head commit of the working directory's git repository). A key whose source gives no value is left out; `session_id` is always the session's own |
| `hindsight.retainEntityKeys`      | `[]`           | Append mode: a list of `retainMetadata` keys whose values are also sent as entities (`{ text: <value>, type: <key> }`), beside the files the tool actions changed or read                                                                                                                                                 |
| `hindsight.retainExcludePatterns` | `[]`           | Append mode: a list of JavaScript regular-expression sources, each compiled with flags `gm`; every match is cut from each message and action turn before it is stored or sent, and a message with nothing left is left out. An entry that does not compile is logged and ignored                                          |
| `hindsight.recallReferenceKeys`   | `[]`           | A list of metadata keys; when set, the recall asks for every source fact and shows after each memory the values of these keys from its own metadata, or from its source facts' metadata                                                                                                                                   |

Tool-initiated `retain` and `learn` writes go through a durable outbox: each memory is written to a private file under `<agentDir>/hindsight-outbox/` (without the bearer token, with recognizable secrets redacted) before the tool reports it queued, and the file is deleted once the server accepts it. Failed deliveries stay on disk and retry with exponential backoff; the next primary session for the same API URL and bank delivers what earlier processes left. Each memory's id doubles as its server `document_id`, so a resend replaces instead of duplicating. Requests the server refuses (HTTP 400, 413, 422), malformed files, and events undelivered for 7 days move to `hindsight-outbox/quarantine/` with a warning and are deleted 30 days later. A 2xx response means server acceptance, not completed extraction. Automatic transcript retention does not use the outbox.

Recall is injected as background context, not instructions, and recalled memory is also available as extra context during compaction. The first-turn recall is stored in the session file, so resuming, switching to, or forking the session sends it unchanged instead of recalling again; a context reset, a different bank or tag filter, or a branch that edits the first prompt recalls afresh, subject to any failure pause. A failed or timed-out recall leaves the session running without it. Delivering that turn consumes first-turn injection, but schedules a separate later-turn recovery after the pause; a recovered result is delivered as a hidden message (see below). A first turn merely skipped during an existing pause also consumes first-turn injection when delivered, but does not schedule recovery of its own, including after a reset or a session switch that keeps the same state. Cancelling that paused turn before delivery leaves first-turn recall available once the pause ends. A successful empty recall is adopted and does not retry; a cancelled preparation that never commits adopts nothing. A new process can recall afresh if the transcript has no saved recall; it does not inherit a failure pause. A first-turn recall that goes out in the system prompt goes out as its own last block, after the memory instructions, and every later build of the prompt (a rebuild after a settings change, a held change's rebuild, the build of a process that resumes the session, which takes the recall the transcript recorded from the start) lays it out the same way, so a rebuild that changes nothing else changes no byte of the cached prompt. A process that resumes the session while it still sends the system prompt the conversation was last sent with, which carries that recall, adds no second copy of it at its first prompt, and a settings change held since the resume stays held; when nothing else differs, the process's own build is that prompt, and nothing replaces it five minutes after the resume. Hindsight memories cannot be looked up by id, so changes to them since the recall are not reported. Mental models are still reloaded when a new process starts; a process that resumes the session while it still sends the system prompt the conversation was last sent with (see `system-prompt` in [session](./session.md)) keeps that prompt, with the mental models it carries, and the reloaded ones go out with the process's own system prompt when that prompt does. Selecting Hindsight exposes `recall`, `retain`, and `reflect`; `memory_edit` is not available because upstream Hindsight memories are not edited through this backend.

Hindsight's later-turn recovery always uses a hidden message, including on models without prefix binding. A compaction recall supplies only the compaction request; it does not adopt a conversation recall or add a system prompt block for later turns.

A failed Mnemopi recall is retried on each later turn until one succeeds; a pending Hindsight recovery retries only after its failure pause ends. On a model that binds its thinking to the cached prompt (such as Claude Opus 5.5), a recall that succeeds after the model has already answered goes out as a hidden `memory-recall` message after the turn's newest content, not as a new system prompt block, so the conversation's cached prompt still holds. From then on the conversation carries that recall in a message, not in the system prompt: a system prompt rebuild (a model switch, a settings change) leaves the recall out of the memory instructions, and each request whose context holds no such message sends the recall again, once, after its newest content. That covers a `/tree` move to a branch the message is not on, a compaction that summarized it (the one a long prompt starts before its request, and one between the tool calls of a run, included), and a newer recall that replaces it (after the memory store changes, say), which goes out the same way while the older message stays in the history. A resumed session whose transcript carries the message, before or after a compaction, is not given the recall again in the system prompt. A recall on the first turn stays in the system prompt as before. A reset of the recall withdraws it, so no later request sends it again: `/memory clear`, a `hindsight.*` settings change or a cwd move that rebuilds the Hindsight state (the next turn recalls afresh, subject to the destination scope's stored failure pause), a switch to another memory backend, and a new transcript. On such a model the prompt rebuild after a `hindsight.*` settings change is held like any other settings change, so a first-turn recall stays in the system prompt until the held change goes out; `/memory clear` and a cwd move rebuild it at once.

Each recorded recall names the scope it read (for Hindsight its server, as the client sends to it, account, bank and tag filter; for Mnemopi its banks and databases). The server is `hindsight.apiUrl` read as a URL, without trailing slashes, so a scheme or host in capitals, a default port or a trailing slash names the same server; the account is a hash of the API token without surrounding whitespace, so a new token for the same account is another one. A process that resumes the session takes the transcript's recall as the conversation's own only when it was recorded for the scope the live backend reads: one recorded under another bank, server, token, tag filter or backend, or read where the scope cannot be (a Mnemopi bank directory that cannot be created), is neither appended to the system prompt nor sent as a hidden message, and the live backend recalls afresh. A hidden `memory-recall` message is not the conversation's (nor the sign that a reused recall went out hidden) when the newest recall recorded with its text has another scope, a reused recall's change reports are only those of its scope, and a stored system prompt whose last block is a recall the conversation does not carry as its block is not restored on a resume within the live cache entry: the process's own build goes out.

`/memory view`, `/memory stats`, `/memory diagnose`, and `/memory enqueue` operate through the active Hindsight state. `/memory clear` first drains pending retains, then clears only the local session state and recall cache, and withdraws the recall the conversation carries as a hidden message. It **does not delete the server-side bank**; delete that bank with the Hindsight UI or API.

## Sharpshooter backend

Sharpshooter keeps three short project decision files — `architecture.md`, `product.md`, and `style.md` — and injects them into the system prompt. It needs no server; files live under `<agentDir>/memories/sharpshooter/<bank>/`, where the bank is derived from the working directory, so each project has its own decisions.

```yaml
memory:
   backend: sharpshooter
sharpshooter:
   minPromptLength: 4
   intervalMinutes: 5
```

**Extraction:** each user prompt in the main session (subagents are skipped) goes to the extraction model, which records durable decisions the user made — architecture, product, and style decisions, constraints, rejected approaches, and corrections — as deltas in a per-session queue. Slash commands and prompts shorter than `sharpshooter.minPromptLength` characters are not sent; a session runs one extraction at a time, and a prompt that arrives while one is running is not extracted. Short replies such as "opt 2" are resolved against the preceding assistant message, but at the default of 16 characters they are too short to be sent — lower `sharpshooter.minPromptLength` to capture them.

**Consolidation:** a scheduler checks every minute and, once `sharpshooter.intervalMinutes` have passed since the last run, applies the queued deltas to the three files in one model pass and removes them from the queue. `/memory enqueue` consolidates immediately; `/memory queue` lists pending deltas and `/memory clear` deletes the project's files and queue.

| Setting                            | Default | Description                                                                                                                                                                                                                                                                        |
| ---------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `memory.backend`                   | `off`   | Set to `sharpshooter` to enable this backend                                                                                                                                                                                                                                       |
| `sharpshooter.model`               | unset   | Model selector for extraction and consolidation; unset uses the `smol` role                                                                                                                                                                                                        |
| `sharpshooter.minPromptLength`     | `16`    | Prompts shorter than this many characters are not sent for extraction; values below `2` act as `2`. Characters are counted as displayed (one CJK character or emoji is one), the same in every language, so Chinese users may lower it to capture short replies such as "用方案二" |
| `sharpshooter.intervalMinutes`     | `5`     | Minimum minutes between consolidation runs                                                                                                                                                                                                                                         |
| `sharpshooter.injectionTokenLimit` | `15000` | Approximate token cap for the decision files injected into the system prompt                                                                                                                                                                                                       |

## Key files

- `packages/coding-agent/src/memories/index.ts` — pipeline orchestration, injection, clear/enqueue entry points (the `/memory` command routes here via `packages/coding-agent/src/memory-backend/local-backend.ts`)
- `packages/coding-agent/src/memories/storage.ts` — SQLite-backed job queue and thread registry
- `packages/coding-agent/src/prompts/memories/` — memory prompt templates
- `packages/coding-agent/src/internal-urls/memory-protocol.ts` — `memory://` URL handler
