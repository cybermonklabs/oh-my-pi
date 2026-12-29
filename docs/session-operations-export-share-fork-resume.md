# Session Operations: export, dump, share, fresh, clear, fork, resume/continue

This document describes operator-visible behavior for session export, sharing, conversation reset, lifecycle, fork, and resume operations as currently implemented.

## Implementation files

- [`src/slash-commands/builtin-collaboration.ts`](../packages/coding-agent/src/slash-commands/builtin-collaboration.ts) — export/dump/share command specs
- [`src/slash-commands/builtin-lifecycle.ts`](../packages/coding-agent/src/slash-commands/builtin-lifecycle.ts) — lifecycle command specs
- [`src/modes/controllers/command-controller.ts`](../packages/coding-agent/src/modes/controllers/command-controller.ts) — TUI execution
- [`src/modes/controllers/selector-controller.ts`](../packages/coding-agent/src/modes/controllers/selector-controller.ts) — resume/import picker and cwd transition
- [`src/session/agent-session.ts`](../packages/coding-agent/src/session/agent-session.ts)
- [`src/session/session-manager.ts`](../packages/coding-agent/src/session/session-manager.ts)
- [`src/export/html/index.ts`](../packages/coding-agent/src/export/html/index.ts)
- [`src/export/share.ts`](../packages/coding-agent/src/export/share.ts)
- [`src/export/custom-share.ts`](../packages/coding-agent/src/export/custom-share.ts)
- [`src/cli/flag-tables.ts`](../packages/coding-agent/src/cli/flag-tables.ts) — restart argument rewriting
- [`src/main.ts`](../packages/coding-agent/src/main.ts)

## Operation matrix

| Operation                                 | Entry path                   | Session mutation                              | Session file creation/switch                                                                                                                                                                                                                                                                                                                                                               | Output artifact                                                                     |
| ----------------------------------------- | ---------------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| `/dump [all]`                             | Slash command (TUI/headless) | No                                            | No                                                                                                                                                                                                                                                                                                                                                                                         | Clipboard/command text plus best-effort temporary JSON sidecar; `all`: temp zip     |
| `/export [--themes] [path]`               | Slash command (TUI/headless) | No                                            | No                                                                                                                                                                                                                                                                                                                                                                                         | HTML file                                                                           |
| `--export <session.jsonl> [outputPath]`   | CLI startup fast-path        | No runtime session mutation                   | No active session; reads target file                                                                                                                                                                                                                                                                                                                                                       | HTML file                                                                           |
| `/share`                                  | Slash command (TUI/headless) | No                                            | No                                                                                                                                                                                                                                                                                                                                                                                         | Encrypted share link (gist or share server); temp HTML only for TUI custom handlers |
| `/new`                                    | Interactive slash command    | Yes (starts an empty conversation)            | Switches identity and materializes a new header in persistent mode                                                                                                                                                                                                                                                                                                                         | None                                                                                |
| `/fresh`                                  | Slash command (TUI/headless) | Yes (provider-facing in-memory id/state only) | No; keeps current session file/header                                                                                                                                                                                                                                                                                                                                                      | None                                                                                |
| `/clear`                                  | Interactive slash command    | Yes (clears live/model conversation context)  | Retains identity/file/history; a lazy session still follows the normal persistence gate                                                                                                                                                                                                                                                                                                    | Appends `reset_boundary`                                                            |
| `/delete`                                 | Interactive slash command    | Yes (starts an empty conversation)            | Attempts to delete the current persisted session and artifacts, then switches to a lazy successor (no empty file until content)                                                                                                                                                                                                                                                            | None                                                                                |
| `/fork`                                   | Interactive slash command    | Yes (active session identity changes)         | Creates new session file and switches current session to it (persistent mode only)                                                                                                                                                                                                                                                                                                         | Copies artifact directory to new session namespace when present                     |
| `/fork pane`, `/fork window`, `/fork tab` | Interactive slash command    | No (parent session retained)                  | Opens a child OMP process from the flushed current transcript in a multiplexer pane/group (tmux window, Zellij/Herdr/Orca tab, or CMUX workspace)                                                                                                                                                                                                                                          | Child receives a separate forked session                                            |
| `--fork <id\|path>`                       | CLI startup                  | Yes after session creation                    | Creates a new session fork from the selected source into current cwd/session dir                                                                                                                                                                                                                                                                                                           | Copies source artifacts recursively by default                                      |
| `/resume [id\|@claude\|@codex]`           | Interactive slash command    | Yes (active in-memory state replaced)         | Switches to a selected/matched session, or imports a selected foreign session                                                                                                                                                                                                                                                                                                              | None                                                                                |
| `--resume`                                | CLI startup picker           | Yes after session creation                    | Opens selected existing session file (picker opens in current-folder scope; the global list is preloaded only for the empty-everything early exit and instant Tab switching)                                                                                                                                                                                                               | None                                                                                |
| `--resume <id\|path>`                     | CLI startup                  | Yes after session creation                    | Opens existing session; a missing recorded cwd may be re-rooted into the current directory (for ID-valued resumes under `rpc`, `rpc-ui`, and `acp`, a session filed in the launch directory's own default session directory, or from a removed worktree of the launch checkout's repository, moves into the launch directory without a question; a session filed elsewhere opens in place) | None                                                                                |
| `/restart`                                | Interactive slash command    | Yes (process relaunches)                      | Keeps configuration flags; restores a materialized session (`--restore`), otherwise starts fresh                                                                                                                                                                                                                                                                                           | None                                                                                |
| `--continue`                              | CLI startup                  | Yes after session creation                    | Opens terminal breadcrumb or most-recent session; creates new one if none exists                                                                                                                                                                                                                                                                                                           | None                                                                                |

## Export and dump

### `/export [--themes] [outputPath]` (slash command)

Flow:

1. The collaboration command spec (`src/slash-commands/builtin-collaboration.ts`) parses headless arguments with `parseExportArgs`; the TUI delegates to `CommandController.handleExportCommand`, which uses the same parser.
2. `--themes` selects the configured dark/light TUI themes instead of the standalone web palette. After removing that flag, at most one path is accepted (wrap a path containing spaces in quotes); extra tokens produce `Usage: /export [--themes] [path]`.
3. `AgentSession.exportToHtml()` calls `exportSessionToHtml(sessionManager, state, { outputPath, palette, themeNames })`.
4. The TUI shows the path and opens the file in a browser. Headless command execution prints the path without opening it.

In the TUI, `/export` targets `viewSession`: a focused subagent exports its own
transcript and descendants, not the main session. `/dump` and `/share` still
target the main session.

Behavior details:

- `--copy`, `clipboard`, and `copy` arguments are explicitly rejected with a warning to use `/dump`.
- Export embeds session header/entries/leaf plus current `systemPrompt` and tool descriptions from agent state. `previousSessionFiles` is omitted from exported headers.
- The viewer uses the `/stats` design, with Auto/Light/Dark themes; Light uses soft-gray surfaces and high-contrast secondary text. The sidebar lists the main session, nested subagents, and advisors; selecting a session or a task-card agent opens its transcript and conversation tree. Session and message links preserve the selected transcript.
- Child transcripts stored next to the session file (`<session>/<AgentId>.jsonl`, recursively for nested spawns) are embedded as `subSessions`, including advisor and gzip-compressed transcripts. Discovery descends only into real child directories and flags tombstoned agents as `aborted`. `includeSubSessions: false` in `ExportOptions` excludes child transcripts and their trace tracks.
- Main and included child images are embedded as bytes, not machine-local blob references, including cold plain, gzip and advisor transcripts. Export resolves detached entries one at a time and leaves the session and shared child-collection defaults unchanged.
- The bottom **Timeline** drawer and **Trace** view reuse `/trace`'s span assembly and viewer: duration/turn/call axes, idle compression, search, zoom, nested tracks, entry details, and tool aggregates. **Jump to transcript** opens the corresponding session and message. All transcript and trace data remain embedded; no stats server is needed. Both development and release exports load shared libraries from `stencil.so`, so opening the HTML requires network access.
- Tool calls use `<omp-tool-view>` (shared with collab-web); traces use `<omp-session-trace>` (shared with stats). `bun gen:export-viewer` bundles these with the shell, styles and default themes. A source checkout inlines the generated viewer into each export; packaged releases load their versioned viewer from `build.stencil.so`. Both load shared Markdown and highlighting libraries from content-addressed `stencil.so/assets/omp/` URLs, pinned with Subresource Integrity. Only viewer code is uploaded, never session data.
- Packaged exports add roughly 2 KiB of fixed HTML overhead; source exports also contain the generated viewer. `--themes` embeds the selected TUI theme overrides in addition to the session data.
- No session entries are appended during export.
- The default filename is `omp-session-<session-file-stem>.html` in the current directory. HTML export is not secret-redacted or encrypted; it can contain raw context, image data, and extension payloads.

Caveat:

- A source checkout needs `bun gen:export-viewer` before exporting. A missing generated viewer reports the command to run; packaged viewer assets become available when release CI publishes them.

### `--export <inputSessionFile> [outputPath]` (CLI)

Flow in `main.ts`:

1. Handled early (before interactive/session startup).
2. Calls `exportFromFile(inputPath, outputPath?)`.
3. `SessionManager.open(inputPath, ..., { suppressBreadcrumb: true, throwIfMissing: true })` loads entries, then HTML is generated and written.
4. Process prints `Exported to: ...` and exits.

Behavior details:

- Missing input file surfaces as `File not found: <path>`; empty/malformed-header files fail without creating or replacing the input.
- This path does not create an `AgentSession`, update terminal breadcrumbs, or mutate any running session.
- Standalone export has no live agent state, so it does not add current system-prompt/tool descriptions. It embeds the loaded entries and subagent transcripts.

### `/dump` (clipboard/headless text export)

Flow:

1. The command calls `session.formatSessionAsText()`.
2. If it returns an empty string, the command reports `No messages to dump yet.`
3. Otherwise it also attempts `session.dumpLlmRequestToTmpDir()` and appends the resulting path to the transcript. The TUI copies the combined text to the clipboard; headless/ACP command execution returns it as command output.

Dump uses the live agent message array, not every branch or every historical
JSONL entry. After `/clear` or compaction it reflects the current live context;
use HTML export for the persisted conversation graph.

Dump transcript content includes:

- System prompt
- Active model/thinking level
- Tool definitions + parameters
- User/developer/assistant messages
- Thinking blocks and tool calls
- Tool results and execution blocks (except `excludeFromContext` bash/python entries)
- Custom/hook/file mention/branch summary/compaction summary entries

The best-effort JSON sidecar is named `omp-llm-request-<id>.json` under the OS temporary directory. It contains the current model, thinking level, service tier, system prompt, wire tool schemas, and LLM-converted messages. It persists after the command and can contain raw context or secrets; protect or remove it accordingly. A sidecar failure does not suppress the transcript (the TUI reports the failure; headless execution silently omits the path).

No session persistence entries are appended by dumping.

### `/dump all` (zip of per-agent dumps)

`/dump all` calls `session.dumpSessionArchiveToTmpDir()`, which writes
`omp-dump-<id>.zip` under the OS temporary directory with:

- `session.md` — the same main transcript `/dump` copies
- `llm-request.json` — the same payload as the `/dump` sidecar (best-effort; omitted if conversion fails)
- `subagents/<path>.md` — one file per persisted subagent found by `collectSubSessions` (e.g. `subagents/Scout.md`, `subagents/Scout/Helper.md`), headed `# Subagent: <path>` with the persisted model, thinking level, `Status: aborted` for killed agents, and the messages on the subagent's last-entry branch, deobfuscated like the main session

Subagent system prompts and tool inventories are not persisted, so subagent files omit them. Subagents with no messages are skipped. If subagent discovery fails, the archive still holds the main dump and the report says why subagents are missing. The TUI copies the archive path to the clipboard and lists its members; headless/ACP returns the same report as command output. Like the sidecar, the archive persists and can contain raw context or secrets.

## Share

`/share` publishes an end-to-end encrypted snapshot of the session and prints
a viewer link. Implementation: [`../packages/coding-agent/src/export/share.ts`](../packages/coding-agent/src/export/share.ts).

### TUI phase 1: custom share handler (if present)

The interactive TUI's `loadCustomShare()` checks the active agent directory
(default `~/.omp/agent`) for the first existing candidate:

- `share.ts`
- `share.js`
- `share.mjs`

Requirements:

- Module must default-export a function `(htmlPath) => Promise<CustomShareResult | string | undefined>`.

If present and valid, the legacy contract is preserved: the session is
exported to a temp HTML file (`${os.tmpdir()}/${Snowflake.next()}.html`),
the handler receives its path, and the temp file is removed afterwards.
Handler result interpretation:

- string => treated as URL, shown and opened
- object => `url` and/or `message` shown; `url` opened
- `undefined`/falsy => generic `Session shared`

Critical fallback behavior:

- If custom handler exists but loading fails, command errors and returns.
- If custom handler executes and throws, command errors and returns.
- In both failure cases, it **does not** fall back to the default flow.
- The default flow runs only when no custom share script exists.
- Headless/ACP slash-command execution does not load custom share scripts; it always uses the default encrypted flow.

Custom handlers receive ordinary HTML export, not the default redacted/encrypted
snapshot. Their publishing, encryption, and privacy policy are entirely their
own. The HTML-export contract also means a custom handler cannot share an
in-memory session through this path.

### Default encrypted share

For headless execution, or in the TUI only when no custom share handler is found, `shareSession()`:

1. Builds the main-session snapshot (`header`, `entries`, `leafId`, plus current
   `systemPrompt` and tool descriptions from agent state), omitting header
   `previousSessionFiles`. Unlike HTML export, this flow does not collect
   subagent transcript files.
2. If `share.redactSecrets` is enabled (default) and the obfuscator has configured or regex-discovered secrets, a typed per-field redaction pass rewrites text-bearing header, prompt, tool, entry, sub-session, and message fields. Inline image bytes remain for the later size pass. Opaque provider replay fields and untyped extension payloads (`details`, `data`, `outputSchema`, compaction preserve data) are dropped rather than traversed.
3. The JSON is gzipped and sealed with a fresh AES-256-GCM key
   (`[12B IV][ciphertext+tag]`).
4. Upload target is chosen by `share.store`:
   - **Share server** (default, `store: "blob"`) — `POST <share.serverUrl>`
     (default `https://my.omp.sh/s`) with the raw blob, capped at 1 MB.
     Oversized snapshots are trimmed until they fit: inline images first,
     then long strings (32,768 → 8,192 → 2,048 → 512 character caps), then
     oldest entries. If the reduced snapshot still exceeds the budget, sharing
     fails rather than uploading an oversized blob.
   - **Secret gist** (`store: "gist"`) — when `gh` is installed and
     authenticated, the sealed blob is pushed base64-encoded as
     `session.ompshare.txt` (budget 5 MB sealed; gist raw fetches cap at
     10 MB), falling back to the share server when `gh` is unusable or gist
     creation fails.
5. The link is `<share.serverUrl>/<id>#<base64url key>` in both cases. The
   viewer page served there fetches the blob (hex ids via the GitHub gist
   API, anything else from the server's blob store) and decrypts it
   client-side; the key lives only in the URL fragment and never appears in
   any HTTP request.

The UI reports the share URL (plus the underlying gist URL and a truncation
note when applicable). Headless `/share` prints the same lines. Unlike
`/export`, `/share` works for in-memory (`--no-session`) sessions: the
snapshot is built from live entries, no session file required.

Cancellation/abort semantics in share:

- Loader has `onAbort` hook that restores editor UI and reports `Share cancelled`.
- The upload itself is not aborted mid-flight; cancellation is UI-level and
  checked after the upload returns.

## New and delete

Interactive `/new` starts a new conversation identity. The TUI first aborts any
active compaction; `AgentSession.newSession()` emits the cancellable
`session_before_switch` event, aborts the old run, cancels owned async jobs,
closes provider state, and drains outgoing writes/advisor recorders. Persistent
`SessionManager.newSession()` writes the new header before returning, even
before the first assistant response.

The new session keeps the current model/settings and configured thinking
selector, but clears conversation/queues, todo/checkpoint/tool state, inherited
cache identity, advisor spend, and promoted memory context. Workspace roots are
seeded from current settings, and project instructions are refreshed from disk.
The TUI leaves a focused subagent view and clears its transcript.

`/delete` uses the same transition with `drop: true`. It requires a session-file
path, attempts to delete the old JSONL and artifact tree instead of retaining
them, and still starts a new session if deletion fails. Unlike `/new`, that
successor is lazy: no header is written until it has content, so quitting
without a message leaves no zero-turn session behind. A before-switch hook can
cancel either operation. Both are rejected while vibe mode is active.

## Fresh

`/fresh` (TUI/headless) resets the provider-facing stream state of the current
session **without touching the local transcript, session file, or header**. Use
it to recover from a wedged or corrupted provider stream (stale prompt cache,
a mid-turn glitch, or a server-side conversation id that has drifted) while
keeping the conversation you can see.

`AgentSession.freshSession()`:

- Is rejected while the agent is streaming — wait for the response to finish or
  abort it first.
- Closes every cached provider-session state entry (server-side conversation /
  prompt-cache handles) and reports how many were pruned.
- Mints a fresh provider session id, re-keys memory state, and invalidates the
  append-only context so the next turn rebuilds from the local conversation.
- Leaves the local transcript, session file, and OMP session-manager identity
  unchanged; the provider-facing `AgentSession.sessionId` changes.

Because it keeps both the visible and model-facing conversation, `/fresh`
differs from `/clear` (clear the live/model conversation in place), `/new`
(start a brand-new empty session), and `/delete` (attempt to delete the current
session and start a new one). Only `/fresh` preserves the existing conversation
while giving the provider stream state a clean slate.

## Clear

Interactive `/clear` clears the current conversation context in place. It is
available only in the TUI and is rejected while a response is streaming or a
foreground bash/Python execution is running. If compaction is active, the
command aborts it and waits for it to stop before resetting.

`AgentSession.resetSessionContext()`:

- Drops live messages, queued steer/follow-up turns, pending tool calls, error
  state, checkpoint/rewind and deferred tool state, and session-stop
  continuation state. It also cancels this agent's queued continuation work and
  async bash/task jobs.
- Rotates provider-side session state, re-primes advisors, invalidates
  append-only model context, and resets memory promotion so the next turn
  rebuilds from the base system prompt and current project instructions.
- Retains the session id, title, cwd, model, settings, active plan path, and
  transcript file.
- Appends `reset_boundary` through the normal persistence pipeline. For an
  already materialized session it is durable; an in-memory or still-lazy
  session retains the marker in memory. The collapsed live transcript and
  rebuilt model context begin after the latest boundary, while persisted JSONL
  and full-transcript export retain the pre-reset history.
- After the reset and system-prompt refresh succeed, awaits the `session_clear`
  notification to hooks/extensions so they can invalidate context-dependent
  caches. Empty successful clears also notify; busy/rejected resets do not.
  This does not emit `session_switch` or allow handlers to cancel the clear.

The TUI clears its rendered transcript after a successful clear. This differs
from `/fresh`, which rotates provider stream state without clearing the
conversation; `/new`, which creates a new session identity and transcript file;
and `/delete`, which attempts to delete the old persisted session before starting
a new one.

## BTW history

`/btw` history is stored alongside session artifacts and remains outside the main
conversation. See the [BTW command reference](slash-command-internals.md#11-built-in-command-note-btw)
for keyboard controls, follow-ups, persistence, and migration safety.

## Fork

Bare `/fork` creates a new session from the current one and switches the active
session identity. `/fork pane` opens a separate OMP process in a new pane;
`/fork window` and `/fork tab` open it in a new multiplexer group (a tmux
window, Zellij/Herdr/Orca tab, or CMUX workspace). The child starts from the current
persisted transcript, while the parent session stays active and continues
running.

Typing `/fork ` shows `[pane|window|tab]` as dim inline text, and Enter still
runs the bare in-place fork. Typing a prefix (`/fork w`) opens the suggestions
with the rest of the selected argument as dim inline text; Tab accepts it.

Placement commands autodetect tmux, Zellij, Herdr, CMUX, or Orca from the terminal;
`/fork auto` is not a subcommand (valid arguments are `pane`, `window`, and
`tab`). `window` maps to a tmux window, a Zellij/Herdr/Orca tab, or a CMUX workspace.
Plain terminals, `screen`, and `wmux` cannot host this fork placement and receive
an explicit error; use bare `/fork` there instead. Inside a Tern pane with no
multiplexer running in it, Tern opens the fork: `/fork pane` (like bare `/fork`
there) in a new pane beside this one, `/fork window` and `/fork tab` in a new
tab right after this one's, held to that tab's resource limits. A Tern whose
session daemon predates fork tabs opens a pane instead, and omp says so. Where
bare `/fork` would fall back to forking in place, a placement reports why Tern
did not open the fork.

### Preconditions and immediate guards

- Bare `/fork` is rejected with a warning while the agent is streaming.
- A placement fork during streaming asks before launching. The child can omit
  the partial response, and confirming does not stop the parent response.
- Forking is rejected while vibe mode is active.
- Placement forks require an already persisted session transcript; pending
  writes are flushed before the child launches. The parent never switches
  sessions.
- A CLI `--api-key` override cannot be safely passed through a multiplexer command;
  placement forks refuse it rather than exposing the key.
- UI status/loading indicators are cleared only for the original bare `/fork`
  flow.

### Terminal placement flow

For a placement command, the controller rebuilds the child CLI command from the
current CLI entry point and restart-safe launch flags (one-shot selectors such
as `--goal` and positional prompts are dropped). It replaces stale startup
model, thinking, profile, prompt-cache-key, and working-directory flags with the
active session values; the child is pinned to the parent's prompt-cache key so
it reads the cache the parent populated. The child also receives the effective
agent/config directories, the resolved config overlays (which retain their
original paths after `/move`), and the parent's session-dir and XDG base
directories; scope variables the parent does not set are unset rather than
exported empty. It starts with `--fork` and the absolute path of the current transcript. The
generic terminal launcher handles provider-specific execution and reports
capability or launch failures in the TUI. CMUX and Orca launches require
explicit confirmation that the destination's configured interactive shell
accepts POSIX syntax; this is never inferred from the local OS or `SHELL`.
Declining confirmation stops before the session is flushed or a terminal is
launched. `window` and `tab` both map to the multiplexer group placement. The Orca
CLI is resolved in Orca's documented order (`ORCA_CLI_COMMAND`, then `orca-dev` in an
Orca development checkout, then `orca-ide` on Linux outside an Orca terminal, then
`orca`).

Orca's CLI `--command` accepts shell text, not argv, and has no `--cwd`; after
confirmation, OMP supplies `cd <quoted-cwd> && <quoted-command>` using shared
POSIX shell quoting. When Orca cannot show the new tab and starts the child in a
background terminal instead, `/fork` reports that as a warning rather than a
visible tab.

### Session-level flow

The original bare `/fork` uses `AgentSession.fork()`:

1. Emits `session_before_switch` with `reason: "fork"` (cancellable).
2. Flushes pending bash/session writes and drains/detaches advisor recorders.
3. Calls `SessionManager.fork()`, preserving the conversation and its usage attribution.
4. Copies artifacts directory from old session namespace to new namespace (best-effort; non-ENOENT copy failures are logged, not fatal).
5. Updates `agent.sessionId` and inherits the previous provider prompt-cache key unless an explicit prompt-cache key is already pinned.
6. Emits `session_switch` with `reason: "fork"`.

`SessionManager.fork()` behavior:

- Requires persistent mode and an assigned session-file path; the source need not already be materialized on disk.
- Creates new session id and new JSONL file path.
- Rewrites header with:
   - new `id`
   - new timestamp
   - `cwd` unchanged
   - `parentSession` set to previous session id
   - `providerPromptCacheKey` set to the previous header's inherited key, or the previous session id when none was pinned
- Keeps all non-header entries unchanged in the new file.

### Non-persistent behavior

- In-memory session manager returns `undefined` from `fork()`.
- `AgentSession.fork()` returns `false`.
- UI reports `Fork failed (session not persisted or cancelled)`.

### Fork at an entry (`AgentSession.fork(entryId)`, RPC `fork`)

`AgentSession.fork(entryId)` forks from a transcript point instead of the whole session. The RPC `fork` command calls it when `entryId` is given and plain `fork()` otherwise.

- Like the whole-session fork, it is rejected while vibe mode is active.
- `entryId` must be a `message` entry (user, assistant, or any other message role); anything else throws `Invalid entry ID for forking`.
- It throws `SessionBusyError` while `AgentSession.isBusyForSnapshot` is true (a response is streaming, or user bash/eval, compaction, handoff, or retry work is running). The check runs before `session_before_branch`, again after it, and once more after pending bash output and session writes flush. That last check comes before anything of the old session is discarded (pending next-turn messages, async jobs, the auto-learn capture), so a refused fork leaves the session as it was. A prompt admitted during the remaining drain awaits is dropped by the prompt-generation bump at the cut, as for `branch()`. `/btw` branches use the same predicate.
- When `entryId` sits inside an assistant tool-call batch (the assistant message, or a tool result answering it), the cut extends through the batch's recorded tool results, following the tree from `entryId` and stepping over lone non-message entries between results. A fork therefore never ends on tool calls whose results exist in the source session; calls that never got a result stay as they are.
- When the resolved message is the newest message of its branch, the cut goes on through the records written after it, each the only child of the entry before it, up to the branch's end: custom entries (held-change and image-drop records), `model_usage` entries (cache-warm refreshes), labels, title changes and credential pins. A model, thinking-level, service-tier or mode change, a compaction, a hidden message or a split in the tree after the message leaves the cut at the message. The copy then holds what the source records after its newest reply, so it reads the same cache entry with the same figures, whether or not this process had taken those records in.
- The transition is the one `AgentSession.branch()` uses, cut at the resolved entry rather than before it: `session_before_branch` with reason `"fork"` (cancellable; `entryId` is the last entry kept under its own id, not a dropped one as for `branch()`: a label at the cut is re-created under a new id, so `entryId` names the newest entry before it), `SessionManager.createBranchedSession(leafId, { trigger: "fork", copyArtifacts: true })` (`trigger: "rewind"` when the rewind selector cuts at a reply), rebuilt agent messages, then `session_branch` with reason `"fork"`.
- The new file keeps the root-to-entry path including the resolved entry, carries labels for kept entries (re-created after the last kept entry under new ids; an entry written after a label, such as a title, an extension record or a warm refresh's usage, hangs from the label's parent, so the conversation stays whole in this process and in one that resumes the file), keeps the title, and sets `parentSession` to the previous session file. The whole artifact directory is copied in the background (including artifacts only cited by dropped entries), and the new session's artifact manager waits for the copy before allocating ids or resolving spills, so kept `local://N.log` references still resolve and new spills get fresh ids. As for the whole-session fork, the provider prompt-cache key is inherited from the previous header (or the previous session id) unless an explicit key is pinned; the same holds for `branch()`. A Task sibling cache candidate is not carried over.
- After the cut, the session follows the copy as on every copy path (`/btw` and the whole-session fork included): a change the prompt withholds records itself there (and a hold this process ended is ended there), and each image drop the source recorded on any branch for a conversation the copy holds is written into it.
- Works in non-persistent mode (in-memory replacement), unlike the whole-session fork.
- `AgentSession.fork(undefined, { requireIdle: true })` applies the same idle rule to the whole-session fork (before `session_before_switch` and again after the flushes). RPC `fork` passes it for both variants, so both reject with `code: "session_busy"`. Interactive `/fork` does not, so it can still carry a running bash command into the new session.

### CLI `--fork <id|path>`

Startup `--fork` is resolved before normal session creation:

1. `--fork` is rejected with `--no-session`.
2. Path-like values (`/`, `\`, or `.jsonl`) fork directly from the given path.
3. Other values resolve via `resolveResumableSession(...)`: local sessions first, then global search when `sessionDir` is not forced. Matching accepts lowercased session id prefixes, full JSONL filename prefixes, and timestamp-stripped filename id suffixes.
4. The forked file is created in the current cwd/session-dir scope and becomes the active session manager for startup. Source artifacts are copied recursively by default. Missing source files fail instead of producing an empty fork.
   An unresolved tool call on the copied active branch is paired with an
   outcome-unknown result in the child, rather than being marked never executed.
   For a length stop, the never-executed guard is retained only when no
   execution-start marker exists. A source whose process exit was recorded
   after its last message is not repaired here: the child warns about the
   pending calls and pairs them through the normal process-exit recovery.
   The parent transcript is unchanged.
5. Full-context forks automatically seed `providerPromptCacheKey` from the source header's inherited key, falling back to the source session id. Startup drops that automatic inheritance for explicit `--model`, `--thinking`, `--system-prompt`, `--system-prompt-template`, `--append-system-prompt`, `--tools`, or `--no-tools` overrides, or an applicable scoped-model override.

Use `--prompt-cache-key <key>` to pin the provider prompt-cache identity explicitly and independently from both the OMP session id and `--provider-session-id`. `--provider-session-id` continues to control provider session/routing headers and sticky credential selection; `--prompt-cache-key` controls the OpenAI Responses `prompt_cache_key` payload where supported.

## Resume and continue

## Interactive `/resume [value]`

Without an argument:

1. Opens the session selector populated via `SessionManager.listForPicker(currentCwd, currentSessionDir)`. Pinned sessions come first; untitled, prompt-less zero-turn stubs are hidden unless pinned. The picker always opens in current-folder scope; the empty state invites Tab into all-projects instead of auto-switching.
2. Tab toggles to all-projects scope, lazily loading and caching `SessionManager.listAllForPicker()`.
3. On selection, `SelectorController.handleResumeSession(sessionPath, { followContinuation: true })` first follows `findSessionContinuation` to the copy with the newest turn (see CLI `--resume <value>`), then calls `session.switchSession(<that path>)`. If the switch is rejected, it returns `false` and the selector stops without applying the new-session UI state.
4. After a successful switch, UI clears/rebuilds chat and todos, then reports `Resumed session` (or `Resumed session in <dir>` when the resumed session belongs to another project, in which case the process cwd and cwd-derived caches are re-pointed via `applyCwdChange`).

With an argument:

- `/resume <id>` resolves an id/filename prefix with local-first, then global fallback, and opens the copy `resolveResumeTarget` picks. It follows that session's continuations, unlike CLI `--resume <whole-id>`, which opens exactly that id (see below). An unknown value reports `Session "<value>" not found`.
- `/resume @claude` and `/resume @codex` open a foreign-session picker. Selecting one converts and persists it under a fresh OMP session identity, then switches to that new session.

## CLI `--resume`

### `--resume` (no value)

- `main.ts` uses `SessionManager.listForPicker()` for the current cwd/sessionDir and opens the picker in current-folder scope. When that list is empty it preloads `SessionManager.listAllForPicker()` so a user-initiated Tab switch is immediate; it does not auto-switch scopes. `No sessions found` is printed only when the global picker list is also empty.
- Selected path is opened with `SessionManager.open(selectedPath)` before session creation; the process/project scope then switches to the resumed session's cwd (`switchToResumedProject`), reloading cwd-scoped settings and plugin caches and re-resolving scoped models.

### `--resume <value>`

`createSessionManager()` resolution order:

1. If value looks like path (`/`, `\`, or `.jsonl`), open directly. A path that does not exist fails with `Session "<path>" not found.` rather than creating a session there.
2. Else `resolveResumableSession(...)` searches:
   - current scope: for a key that is a prefix of a canonical session id (hex digits, with hyphens where a canonical id has them, either case) on a storage with an id table (SQL and Redis storage, `findPathsByIdPrefix`), only the sessions the table names for it under that directory, at any depth, as the whole-id lookup takes them, together with the files directly in it whose generated names carry an id with that prefix, which the directory's load already holds (an older build wrote no row for them), those directly in it before those deeper (a subagent transcript under a session's artifacts directory), newest first within each, read by a range of its index after the directory is loaded, each judged by the header stored now; for any other key, or a storage without an id table, every session of the scope (`SessionManager.list(cwd, sessionDir)`)
   - global sessions only when no explicit `sessionDir` was provided: for a prefix of a canonical id on a storage with an id table, the sessions the same table read names elsewhere under the sessions root, at any depth, those directly in a project directory first, so no list of every session is loaded; for any other key, every session (`SessionManager.listAll()`)
   - then, also only without an explicit `sessionDir`, the transcripts `omp gc --archive` moved out of the sessions tree, newest first; the one that opens is first restored to its own path
3. Matching accepts case-insensitive session id prefixes, full JSONL filename prefixes, and the id suffix after the timestamp in `<timestamp>_<sessionId>.jsonl`. In each scope a session whose id is exactly the value wins over one whose id or file name only starts with it. A prefix of a canonical id looked up through the id table matches only the id a session header names, never a file name: a file named for the key whose header names another id is not opened (step 5 may follow it in the current scope). Each file a lookup reads to match the value (here, in step 4 and among the archives) is read again, never taken from the session listing's cache, which knows a file by its size and modification time: on SQL and Redis storage another process can rewrite a file to another session with the same size and time, so a lookup judges each file by the header it holds now. It uses the [stored-header rule](session.md#session-discovery-utilities). The picker and the listings keep the cache and their lenient read.
4. A whole session id (`8-4-4-4-12` hex digits, either case) opens only a session whose header holds that id, without following continuations. In the current scope first and then, without an explicit `sessionDir`, in each project directory under the sessions root, it reads files named `<timestamp>_<sessionId>.jsonl` for that id, then files whose names hold no id (`current.jsonl`, which a session resumed by path keeps writing). On a storage with an id table (SQL and Redis storage, `findPathsById`) the lookup reads the table once, after it loads the current scope, and reads each file the table names for the id by its key, whatever its name says and whether or not that load held it: the table read that file's header, so a generated file named for another id whose header holds this one is found, and so is a file written between the load and the table read, or one under a session's artifacts directory, in the scope it lies under. In the current scope it reads the files named for the id, whether or not the table names them (an older build wrote no row), then the files with no id in their names together with the other files under it that the table names; under the rest of the sessions root it reads only the files the table names for the id, at any depth, those named for it first, then the others. So it walks no sessions root and loads no list of every session, and a file of another project's directory that the table does not name, one with no id in its name included, is never read. It reads no other file named for another id, and of each candidate file it reads it reads only the 4 KiB prefix a listing reads: not the last 32 KiB a listing reads for a status, nor, past that prefix, the records before a first prompt or reply, so the match it returns has no status, and its assistant turn count is unknown when the prefix of a longer file holds no turn. A row is a hint: each file's header is read before it counts, so a row whose file holds another session, or no longer exists, costs one read and is passed over. On a SQL store with no id table the other project directories are picked by name from a load of every path, as before. A file named for the id that holds another session or no longer parses never matches. When no file holds the id, resolution fails with `Session "<id>" not found.`; `--session-id <id>` instead follows the copies that continue such a file of the current scope (see below). On file storage, without an explicit `sessionDir`, archives follow the same rule (reading archived files as needed): of the archives named for the id, newest first, the first whose header holds the id opens; when none does, the newest that does not read as a session is handed back by its name, so opening it reports why it cannot be read; when each holds another session, nothing matches.
   Candidate selection in project session directories reads only each file's first 4 KiB, which hold its header (a header line that runs past them is read from the stored header window). It reads neither a listing's last 32 KiB for status nor a line pass beyond that prefix for the first prompt or reply; the returned match has no status. Archive and continuation checks can read more.
5. When another key matches nothing, `resolveResumeTarget` looks in the same scopes for a `<timestamp>_<sessionId>.jsonl` file whose name matches but which no longer reads as a session, and takes the copy that continues it. Otherwise resolution fails with `Session "<value>" not found.` A key that is a prefix of a canonical session id, on a storage with an id table, looks in the other project directories only among the files the table names for it, read once by a range of its index for both steps; a changed answer from earlier releases follows: a replaced file in another project's directory (named for the key, holding another session) is not followed, so such a `--resume` answers `Session "<value>" not found.`, with no load of every session. In the current scope a replaced file is followed as before.

Paths and keys other than a whole session id then follow the session's continuations (`findSessionContinuation`, through `resolveResumeTarget` for a key): when its conversation went on in another file of the same directory (a sibling whose header names it in `continuationOf`), the copy with the newest turn opens instead, unless the named file has turns of its own that copy lacks, and a notice names both files. A file that no longer holds the session its generated `<timestamp>_<sessionId>.jsonl` name records was replaced under that session (conflict recovery leaves it as it found it); resume then opens the copy that continues the named session, when one exists. That applies to a path whose file no longer parses, and to a key that matched only the file name (the file holds another session) or found an unlisted file in step 5. A path whose file holds another session opens that session; a file without a generated name records no session id and is never taken as replaced. As in step 3, the continuation searches (this one, and `--continue`'s) read each file they judge again rather than take it from the session listing's cache, and follow a `continuationOf` only from a header the rule of step 3 accepts, so the links they follow are those of the bytes stored now. `--continue`'s walk up to the session its pick continues finds that session by its generated name in the same directory, on every storage (see `docs/session.md`, "Session Discovery Utilities").

A session can have more than one stored copy: one per machine or project directory in a shared SQL or Redis store, a `gc --archive` copy, or a `current.jsonl` beside the file named for the id. For an id or a prefix of one, the copy whose last conversation entry is newest opens, and a tie keeps the copy found first (`newestSessionCopy`). Whichever copy opens, a lookup that finds more than one writes one `info` line to omp's log. In that line, `copies` gives each copy's `path` and its `lastEntry`: the time of its last conversation entry, `none` for a copy that holds no such entry, or `unread` for a copy that could not be read. `opened` is the path of the copy that opens. A file whose header names another session, or that no longer exists, is not a copy, so the line neither counts nor names it.

Id/filename-prefix match behavior (local or global):

- If the matched session's recorded directory no longer exists, CLI asks `Session's directory no longer exists (...). Move (re-root) it into the current directory? [Y/n]`.
   - On yes (default), `SessionManager.open()` is anchored at the missing source cwd with `initialCwd`, then `manager.moveTo(cwd, sessionDir)` re-roots the existing session without duplicating it.
   - On no, startup is cancelled. In non-TTY mode, startup fails with an error directing the user to run interactively.
   - Under `--mode rpc`, `--mode rpc-ui` and `--mode acp` no question is asked, because the protocol owns standard input and standard output. A session whose recorded cwd is missing and whose file is in the launch directory's own default session directory moves into the launch directory without a question. A session filed elsewhere opens where it is stored, with the launch directory as its working directory, as a path-valued resume does, except for the removed-worktree case below.
   - A session recorded in a since-removed worktree of the launch checkout's repository is moved into the launch directory without a question, in every mode.
- If the recorded directory still exists, the matched session is opened directly. Startup later changes the process/project scope to the resumed session's cwd and reloads cwd-scoped settings and plugin caches. It is not implicitly forked.

Path-valued resume opens directly rather than using the missing-directory move
prompt. If its recorded cwd is missing or permission-blocked, startup retains
the launch cwd without relocating the transcript; a failed cwd switch/rescope
also prints a fallback warning.
The same enterability policy applies to picker selections. A missing direct path
fails with `Session "<path>" not found.`; an existing empty file or malformed
non-empty headers fail closed without modifying the file, unless the file was
replaced under a session that went on in a sibling (see above).

## CLI `--session-id`

`--session-id <uuid>` opens the saved session with that id as `--resume <uuid>`
does, or starts a new session under it when none exists. A launcher can record the
id before starting and pass the same id on later launches. The value must be a
lowercase UUID (`8-4-4-4-12` hex digits). Any other value, or the flag with no
value, is a usage error raised while parsing arguments, before a session is opened,
forked or imported.

Startup's `normalizeSessionIdArg()` checks the id with `resolveExplicitSessionId()`:
the current project first, then the other project buckets, in the selected
storage. It loads only the launch's session directory (`--session-dir`, or the
cwd's) into a key-indexed store's view, and on a store with an id table (SQL and
Redis storage) reads the table once after that load: a file the table names for
the id counts once its header holds the id, in that directory when it lies under
it and otherwise, under the sessions root, as another project's. No other
project's files are listed and no whole index is loaded. The lookup of a saved
id's target takes the table's answer that check read, so a saved id reads the
table once; a new id reads it once more in the check made after the claim. On a
store without an id table (file storage) every project bucket's files are judged
as the launch directory's are. With
`--session-dir`, only a session in that directory can be reopened; an id taken
elsewhere is refused. `--fork` and `--no-session` always start a session under the
given id and refuse an id already in use. A live session's ownership lease
reserves its id even before its first write.

The saved-id lookup uses the same filename-first rule as a whole id given to
`--resume`: in the launch's session directory a file named for the id counts
whatever its header holds, a file whose name holds no id (`current.jsonl`) counts
when its header holds the id, and only a matching header opens. A file named for
another id is inspected only when the id table names it for the id. On a store
with an id table, a file of another project's directory that the table does not
name for the id (one named for the id that holds another session, or one with no
id in its name) is not found, and the launch starts a new session under the id;
on a store without one, a file there named for the id reserves it whatever it
holds, so a launch whose id only such a file names fails with
`Session "<id>" not found.` When a file of the launch's session directory named
for the id holds another session or no longer parses,
`findUnlistedSessionContinuation` can select the copy that continues it; a
replaced file in another project's directory is not followed.
Startup keeps that selected target through argument normalization
and manager creation, including the moved-directory prompt and continuation
notice.

Before opening a saved session, startup claims it, so refusal changes neither
its transcript nor the terminal's last-session record. It waits as an explicit
resume does: up to 35 seconds on PostgreSQL and MySQL, with a notice on stderr;
on file storage it waits only under `OMP_SESSION_EXCLUSIVE=1`. A session still
held by another live process is refused before any model call with exit status 1:

```text
Session "<id>" is open in another running omp process. Stop that process, then run this command again to resume it.
```

The opened manager takes its own claim before startup releases the pre-open
claim. The usual moved-directory prompt applies. A packed session moved to
another machine still forks on open, unless `OMP_SESSION_EXCLUSIVE=1` keeps it
in place, as with `--resume`.

For an unused id, startup first takes a confirmed ownership claim and checks
again for a stored session. The first lookup reads the session directory as the
launch loaded it; this check is a real lookup again: it reads that directory
once more and, on a store with an id table, the table once more (two reads for a
new id on a claiming store), so it finds a session another launch stored in
between. If another launch stored it meanwhile, startup resumes that session.
On file storage, without `--session-dir`, an archived session counts as stored,
so a launch never starts a new session under an id that an archive holds. New
sessions retain normal lazy persistence: creation
claims the id and records a fresh terminal breadcrumb, and file storage writes
the session file when the session acquires content or persistence is requested.
SQL and other indexed stores publish the new header conditionally before
recording the terminal breadcrumb; stores without ownership claims also check
for another session holding the id after publishing (on a store with an id
table, a file the table names for the id whose header names it, read with no
load of every path, which can make a third id-table lookup; elsewhere a file
named for the id) and delete their own header if they lose.

File storage and SQLite use local OS locks under `~/.omp/run/session-owners`.
Only processes sharing that directory exclude each other. Separate homes or
containers sharing a transcript directory or SQLite database need PostgreSQL
or MySQL for a lease enforced in the shared database.

`--session-id` cannot accompany `--resume`/`-r`/`--session`, `--restore`,
`--continue`/`-c`, `--from-claude` or `--from-codex`. It is also refused in ACP mode
(`--mode acp`, `omp acp`), which starts a session for each client request.

## CLI `--restore`

`--restore [value]` selects and opens its session exactly as `--resume [value]`
does, then, once the interactive TUI is up, goes on with what the session's last
process left unfinished when it ended (`task/restore.ts`, `restoreSession`). Tern's
session daemon relaunches omp panes with it after a crash: omp reports
`omp_restore=1` (OSC 1337 user variable) beside its session file to say it
understands the flag. `/restart` relaunches with it too.

A turn the process teardown cut off counts as left mid-turn, even though the
teardown was clean: a process-exit dispose (`postmortem.Reason.EXIT`, also used by
`/restart`) aborts the session's own turn with `INTERRUPTED_TURN_ERROR` and records
its `session_exit` as a process exit. The task executor treats that abort of a
foreground `task` call like the job manager's shutdown of a background one: it
aborts the subagent's run the same way and disposes it with a process exit, as the
lifecycle teardown does for a revived agent's turn.

A top-level session that ends while the process goes on (an ACP session's close,
the end of a `/security` scan) stops the turns of the subagents under it, a first run's or a
revived agent's, then releases those subagents: no process exit is recorded,
`--restore` leaves them, and none of them stays live after the session's end.
The subagents of the other sessions the process serves go on.

1. **Subagents first.** Every persisted subagent transcript under the session
   (`<session>/<AgentId>.jsonl`, nested ones included) that its process left
   mid-turn, or whose turn ended because its provider key could not be resolved
   (see below), that was not killed (no tombstone), that has no subagent above it
   that was killed or stopped (see below), and that a cold revive can rebuild
   (a `session_init` contract, not isolated) runs one more monitored turn as a
   background job of its parent, under the subagent's id. The lifecycle reviver
   rebuilds it from its transcript, the turn goes on as below, and the parent
   receives the result as the job's ordinary `async-result`, so a parent waiting on
   that job finds it again. A subagent is judged by the branch its transcript
   selects, as its own session reopens it: a turn on another branch (an abandoned
   turn, or a `/clear` that was rolled back) does not count. It must also belong to
   its parent's current conversation: a `task` result on the parent's active branch,
   after the parent's last `/clear`, names it. A subagent whose `task` result sits
   before that `/clear`, or on a branch the parent left, is work the parent left
   behind: it is not relaunched, and neither are the subagents it spawned. When no
   `task` result names a subagent (the parent's process ended inside the call that
   spawned it), it belongs when its transcript began after that `/clear`.
2. **Then the session's own turn** (`AgentSession.restoreInterruptedTurn`). A turn
   cut off without a `session_exit` record (a crash, SIGKILL or power loss records
   none) is first closed the way exit recovery closes one whose exit was recorded:
   unfinished tool calls get "outcome unknown" results and an interrupted-turn
   abort ends it. Restore follows `/retry`: a tool batch runs again only when
   every result proves that the call never ran, and not once any call started.
   Otherwise the model sees the saved results and continues from there. A call
   that started a relaunched or already-run subagent gets a result that names
   that subagent; calls are matched through `spawnCallId` in `session_init`,
   with `parentToolCallId` as a legacy fallback. Whenever subagents were
   relaunched, a hidden `restored-subagents` notice names them as well.
   Restored subagents get the same rule for their own children.

A turn that ended because no request could resolve its provider key, even after
its retries (a `!command` apiKey that produced nothing, stored credentials that
were disabled or cannot serve, or that could not be read, an OAuth account pool
with no account that can serve, a failed OAuth refresh), is retried too,
whatever exit followed it: nothing was sent, and a subagent's process exits
normally on such a turn. Such a subagent's parent got the failed result at once,
so the subagent is relaunched only while its parent still waits on it, judged
by its own parent's current conversation (after that parent's last `/clear`, on
its active branch): a sync subagent while no `task` result there settles it, a
background one while no handover of its result is there. A handover is a
delivery of its job's result (an `async-result` message), a `wait` that
returned the settled job, or a kill (`write` to `proc://<id>/kill`) of the
settled job; for a subagent an eval cell started (`tool.task`, `agent()`, a
work pool's worker) also the cell's own: a bridged `tool.task` or `tool.wait`
that returned the result, `agent()` with `wait()` (the `delivered` record it
writes first), a `peek` that shows a pool worker's settled latest batch, and
the pool's result, whose report names its workers, wherever its delivery, a
`wait` or a kill returns it. A handover counts at the time it happened (when
the cell got the result, or when the pool drained), not when the entry that
holds it was written. A stopped work pool records each worker's spawn
discarded, and a discard written after the worker's transcript began leaves the
worker, whatever was handed over before it. When the parent's process
ended inside a sync call, the call recorded no result, or one that settles
nothing: the result of a run that exit cut off (`aborted`) or that was lost with
its worker thread (`workerLost`), followed at most by the record that ends the
turn as the process goes away. That record is the interrupted-turn abort, which
exit recovery writes and a dispose for the process exit leaves, or an abort
without a reason (`Request was aborted`), which a dispose for a quit, `/restart`
or a signal leaves. Any other assistant message after such a result (a reply, an
error, the user's stop) is a turn the parent took after reading it, as when a
worker crashed while the parent ran on: the result then settles the subagent.
The `task` result that only started a background job settles nothing, nor does
a result written before the subagent's last turn began (its task prompt, or the
message that woke it again): that result answered an earlier turn, and the
parent waits on this one. A parent that holds the failed result acts on it
itself. A restored turn, or `/retry`, that runs a batch again whose every result
proves its call never ran leaves the batch's first run on a branch of its own, below the
batch's reply; for a subagent spawned in the current conversation (its spawn
record names a call there), a handover on such a branch counts too, also when
the replay itself was cut off before its first result. Such a branch is known
from both sides. Its own entries are only: error results of that reply's calls,
or of the calls of a reply dropped there; replies dropped there, with or without
calls (one a cut-off ended, an abort or a failed attempt, or any `length` stop:
one still in the context blocks every replay, so one on that branch was
dropped); the empty-stop retry's marker; compactions; and records that are no
turn (start, job, exit and discard records, model and thinking changes, usage,
labels, eval snapshots, also the one a compaction stores as a message). The
branch the conversation went on with starts one of that reply's calls again
before any new input, or `--restore` itself is about to run that batch again: it
resumes the branch's turn, closes it (results for the calls left unfinished,
then the interrupted-turn abort), and the batch's error results then follow the
reply in the context, which is when `/retry` replays a batch whose results prove
its calls never ran. Records between
them, such as a fallback revert's model change or an exit record, keep that; a
context message between them (the eval snapshot a `/tree` move, a start or a
compaction writes, a branch summary), a later reply, or a closing that gives the
reply's calls no results (a session switch, a turn that ended on its key) makes
restore ask the model again, and the first run is not read. A replay that wrote
nothing before it was cut off leaves no fork at all: its move to the reply is in
memory only, and the first run stays the selected branch. A branch the parent's
user left fails one side when its calls neither ran again nor will: it holds a
turn (their prompt, a reply, a call that ran to its end), or on the branch they
went on with their new input comes before any start record (a `/tree` move to
the reply after an Esc, then a prompt), the reply's result has no start record
(a `/tree` re-answer of an `ask`), restore resumes no turn (a `/tree` move, then
a quit, `omp -c` and a `/restart` before any input), or the move's eval snapshot
sits between the reply and its results (a `/tree` move, then a kill or a
`/restart`). It does not count: the conversation they went on with never got
those results.

When a reply was replaced, an unrecorded spawn belongs to the selected branch
only when a saved entry places the parent's return to it. The activation
written by the current restore does not supply that evidence for the previous
process. Earlier branch summaries and activation records still can.

A restore never runs any tool of a batch again once any call in that batch has a
`tool_execution_start` record: its effects may have happened, even when its result
is unknown. The model answers from the saved or unknown outcome instead. With no
started call, restore replays the batch but skips calls whose subagents it
relaunched, or whose earlier restore skip says those subagents ran. Other calls
of that unstarted batch run again. A skipped call records which subagents already
do its work, or where to read their earlier result. Whenever subagents were
relaunched, the hidden notice naming them is kept for either kind of batch.

An abort while such a turn waits to retry ends it or leaves it by who gets its
result:

- A stop by whoever gets the result ends the turn with an aborted record ("Retry
  cancelled") after its failed attempt, and `--restore` leaves it: the user's stop
  (Esc, or an RPC `abort` or `abort_retry`), or the task executor ending a
  subagent's run (its request budget, its time limit, or a `yield` that waits on
  its jobs), whose parent gets the aborted result. The owner's cancel of a
  background job stops the subagent the job runs. A dispose while the process goes
  on stops it too: a kill, a park, or the end of a top-level session whose process
  goes on, with the subagents under it that the end releases.
- A process exit or shutdown cuts the turn off instead, and `--restore` goes on
  with it: the session's dispose (a quit, a signal, `/restart`), an abort with
  `cutOff` or with `INTERRUPTED_TURN_ERROR` (the reason a shutdown gives), and the
  owner's shutdown of its subagents.
- A sync subagent follows its parent's turn, whose abort reason says which it is:
  any stop of the parent (the user's, one the session makes itself such as `/new`,
  or the task executor's stop of a parent subagent) stops it too, and the
  parent's process exit or shutdown cuts it off. An abort reason that says
  neither cuts it off.
- A subagent's own jobs (its eval `agent()` handles, its workpool batches) follow
  how it ended: its kill, its park, or the end of its run after a stop or a finish,
  stops their subagents; its parent's process exit cuts them off, whether the
  subagent is idle or running (which also cuts off the jobs that a follow-up or IRC
  wake turn of an idle subagent started). Only the process exit cuts them off: a
  top-level session that ends while the process goes on (an ACP session's close,
  the end of a `/security` scan or another helper session, a headless session that
  a failed `/move` ends) stops them instead, and a turn such a subagent still runs,
  its own background jobs and their subagents' jobs too, so no process exit is
  recorded for their subagents and `--restore` does not relaunch them. A vibe
  worker's turn and its own jobs stop at its parent's teardown and at a
  switch of the parent session, so `--restore` does not relaunch a vibe turn. A
  `/tan` clone's own jobs follow its background job: a cancel of the job, or the
  tan's finish, stops them, and the parent's process exit cuts them off.
  `--restore` also leaves every subagent under a subagent that was
  killed or whose last turn a stop ended (the user's interrupt, or "Retry
  cancelled"), even one that a cancel without a reason cut off. The session itself
  is no such ancestor: its own stop leaves its background jobs running.

Nothing else is continued when the last turn finished, failed, or the user interrupted
it, or when a normal exit was recorded after it (the user quit with it
interrupted). Nothing behind a `/clear` is restored, not even a turn whose key
could not be resolved: the user ended that conversation. `--restore` is
interactive only, takes no prompt, and cannot be combined with `--continue`,
`--fork`, imports, `--goal` or `--no-session`.
`/restart` drops a launch `--restore` like the other one-shot selectors and adds
its own for the current session.

## CLI `--continue`

`SessionManager.continueRecent(cwd, sessionDir)`:

1. Resolves the session directory for the current cwd.
2. Reads the terminal-scoped breadcrumb. A fresh breadcrumb whose lazy JSONL is still absent starts fresh rather than reopening an older conversation. Explicit `newSession()` boundaries already have a durable header.
3. If it points into a nested artifact/subagent session, resolution walks up to the top-level interactive parent session (up to eight levels).
4. A matching-cwd breadcrumb is used when it lies within an explicitly supplied session directory, if any. Otherwise discovery chooses the newest session with resumable content, skipping untitled, prompt-less zero-turn stubs.
5. For a different, missing recorded cwd, automatic re-rooting additionally requires the current directory's device/inode to match the breadcrumb's recorded directory identity and no genuine current-project session to take precedence. A deleted/unmounted path, legacy breadcrumb without identity, or cross-filesystem move is not enough evidence to relocate history.
6. When the chosen session's conversation went on in another file of the same directory (its header names the chosen session in `continuationOf`), chooses that copy instead and reports it to the `onSessionContinuation` option (the CLI prints a notice); step 5 re-roots that copy, not the file the breadcrumb names. A session the breadcrumb names is kept when it has turns its continuation lacks, as with `--resume`; a pick by write time takes the linked copy with the newest turn in either direction.
7. Opens the chosen session, or creates a new one when no candidate exists.

For compatibility, `--continue <full-UUID>` is normalized to `--resume <UUID>` when the UUID is the sole positional message. The `autoResume` setting invokes the same `continueRecent` behavior when no explicit session flag/session directory is supplied, and restores session model/thinking state when a prior transcript was found.

If implicit interactive auto-resume exhausts the saved models and model-fallback policy forbids substitution, startup closes the skipped session, warns, and starts a new session without its history or provider cache identity. It does not retry older transcripts or weaken restoration policy. When `--max-time` is set, the new session keeps the launch's original absolute deadline; time spent on the failed restore is not added back to the budget. Explicit `--continue`/`--resume`, runtime `/resume`, and headless/SDK hosts still fail closed under the same policy; an explicit model override remains an intentional way to restore the transcript with another model.

This is startup-only behavior; there is no interactive `/continue` slash command.

## Restart

Interactive `/restart` tears down as a process exit (`postmortem.Reason.EXIT`): the
session's turn and every running subagent, foreground or background, are cut off
rather than stopped. It then flushes postmortem cleanup and stdout and relaunches
the CLI. `restartArgv()` preserves launch configuration flags but strips original
prompts/`@file` positionals and one-shot session selectors (`--session`,
`--resume`, `--restore`, `--continue`, `--fork`, `--session-id`, and foreign imports). The relaunch
puts `--restore <session-file>` right after the command, only when the session
actually exists on disk, so the
new process goes on with what the teardown cut off exactly as it would after a
crash (see [CLI `--restore`](#cli---restore)); an in-memory or never-materialized
session restarts fresh. It asks the store
after the teardown closed the session (`await isSessionOnDisk()`), which reads a
key-indexed store's file by its key again when the close let go of it, so a
session of another project's directory is restored too; a store that fails that
read is reported, and nothing is relaunched.

POSIX uses process-image replacement when available. On Windows, a launcher
keeps the terminal attached and starts each replacement after the old
interactive process exits. It returns the final process's exit status. A failed
POSIX exec falls back to spawning with inherited terminal streams.

## How session switching actually mutates runtime state

`AgentSession.switchSession(sessionPath)` does the runtime transition used by resume-like operations:

1. Emit `session_before_switch` with `reason: "resume"` and `targetSessionFile` (cancellable).
2. Disconnect the agent event subscription, abort in-flight work, and run the optional pre-switch reconciler.
3. Flush pending bash/session writes and capture rollback state: session manager state; agent messages and all queues; model/thinking/service tiers; tools and prompts; provider/cache ids; memory promotion; and checkpoint rewind state.
4. Clear agent and next-turn queues. For a different file, drain/detach advisor recorders.
5. `sessionManager.setSessionFile(sessionPath)`, update provider-cache/session ids and memory keys, build the display context, resolve the recorded model, and rehydrate checkpoint state. When no recorded model can be restored for a different file, the switch fails here with `Could not restore model <provider/id>` (see below).
6. Emit `session_switch` with `reason: "resume"`.
7. Replace agent messages, reset advisor state, and synchronize todos. Close cached provider sessions for a different file, or for a same-file reload whose replay messages changed.
8. Apply the resolved (or explicitly requested) model. If the loaded branch ended with an interrupted turn, append its synthetic abort message and rebuild context.
9. Restore configured/effective thinking and per-family service tiers, falling back to current settings when the target branch has no corresponding entries.
10.   For a different transcript, reset memory context; for any conversation rewrite, clear session-scoped tool state.
11.   Reconnect agent events, run the optional session-switch reconciler (interactive mode uses it to re-enter persisted modes such as plan), and best-effort refresh the workspace-root system-prompt block. Reconciler/prompt-refresh errors are logged rather than rolling back the committed switch.
12.   Restore target advisor cost state, finish the bash transition, notify session-change callbacks when the session id changed, and return `true`.
      `switchSession()` returns `false` when a before-switch hook cancels or cwd policy rejects the transition. A cross-project switch without a cwd-change callback is rejected rather than silently adopting the target cwd; callback rejection is also cancellation. The interactive selector checks this result and leaves the existing session/UI unchanged.

If a throwing step in the guarded transition fails, `switchSession()` restores the captured session, agent queues/messages, tools/prompts, requested model with its list candidates and serving route, thinking/service-tier, provider/cache, memory, and checkpoint state; it reconnects the prior agent subscription and re-runs mode reconciliation before rethrowing.

The outgoing session's claim remains held while the target loads and pending
writes settle. A failed or refused switch restores that claim without an
ownership gap. Reloading the same SQL-backed session keeps its id, journal and
claim even when its transcript exists only in the database.

SQL storage also permits only one independent journal writer per session in a
single store. A second manager cannot co-write the first manager's journal; it
moves to a sibling, or stops under `OMP_SESSION_EXCLUSIVE=1`. A coordinated
same-journal handover, such as `cloneCurrentSession()`, can share the journal.
A matching session id alone, including a copy of the transcript, gives no such
authority.

Normal resume switching opens an existing transcript. Because it delegates to
`setSessionFile()`, a missing/empty explicit target can instead materialize a
new session at that path; malformed non-empty headers are rejected.

Model restoration fails closed, like startup resume: a switch never silently moves a transcript to a model it did not record. Only a session created with `hasUI` and `allowSessionModelFallback` (the TUI), with `retry.modelFallback` on, keeps its current model instead, and warns `Could not restore model <provider/id>. Using <provider/id>`. An explicit `model` option (RPC `open_session`/`switch_session` with `provider`/`modelId`) replaces the recorded model, and a same-file reload keeps the current one. As at startup resume, the target's `model-candidates` entry gives its requested model's candidates (that model restores without a key while they serve), and its `model-cooldown` entries hold each route until its deadline.

## Event emissions and cancellation points

### Switch/fork lifecycle hooks

For `newSession`, `fork`, and `switchSession`:

- Before event: `session_before_switch`
   - reasons: `new`, `fork`, `resume`
   - cancellable by returning `{ cancel: true }`
- After event: `session_switch`
   - same reason set
   - includes `previousSessionFile`

`ExtensionRunner.emit()` returns early on the first cancelling before-event result.
When a before-switch hook cancels, `switchSession()` returns `false` and does not emit the after-switch event.

### Custom tool `onSession` behavior

SDK bridges extension session events to custom tool `onSession` callbacks:

- `session_switch` -> `onSession({ reason: "switch", previousSessionFile })`
- `session_branch` -> `reason: "branch"`
- `session_start` -> `reason: "start"`
- `session_tree` -> `reason: "tree"`
- `session_shutdown` -> `reason: "shutdown"`

These callbacks are observational; they do not cancel switch/fork.

### Other cancellation surfaces relevant to this doc

- `/fork` is blocked while streaming (user must wait/abort current response first).
- `/resume` selector can be cancelled by user closing selector.
- Cross-project `--resume <id>` can be cancelled by declining the missing-directory move/re-root prompt.
- `/share` has a UI abort path (`Share cancelled`); the upload itself is not killed mid-flight.

## Non-persistent (in-memory) session behavior

When session manager is created with `SessionManager.inMemory()` (`--no-session`):

- Session file path is absent.
- `/export` fails with `Cannot export in-memory session to HTML` (propagated to command error UI). `/share` still works: the snapshot is built from live entries.
- `/fork` fails because `SessionManager.fork()` requires persistence.
- `/dump` still works because it serializes in-memory agent state.
- Native CLI `--resume`, `--continue`, and `--fork` are rejected with `--no-session`; the preliminary startup parse may allocate an in-memory manager, but validation rejects these combinations before normal execution.

## Known implementation caveats (as of current code)

- `/share` custom-share failures do not degrade to the default encrypted share flow; they terminate the TUI command with an error.
- `/delete` treats deletion as best-effort: it attempts to delete the current
  session JSONL and artifact directory, logs any deletion failure, and still
  creates and switches to a new session. A failed or partial deletion can leave
  the old session or its artifacts on disk, so `/delete` is not a guaranteed
  erasure boundary.
