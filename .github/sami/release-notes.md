# Oh My Pi 19.4.8, fork release

This release moves the fork from upstream Oh My Pi 18.18.6 to upstream 19.4.8, and carries the fork's changes again on top of it. The page of this release lists each part that it drops, replaces or keeps in another form. The upstream base is commit `eb1436866133ef2d637d6feed7c25d0ea13ae6a4`.

These notes compare this release with the previous fork release, built on 18.18.6 and published on 26 December 2026 ("the previous release" below). Upstream's own changes are in `packages/coding-agent/CHANGELOG.md`. These notes give what a user of the fork notices: the fork's repairs, the changed defaults, and the known limits.

Some terms used below:

- ACP mode: `omp acp`, where an editor or another client drives omp over the Agent Client Protocol.
- RPC mode: omp driven by another program through JSON commands, for example `open_session` and `compact`.
- Subagent: an agent that omp starts for a `task` call.
- Session store: where omp keeps conversations, either files or a SQL database (SQLite, PostgreSQL, MySQL or MariaDB).
- Compaction: omp replaces the older part of a conversation with a summary that a model writes, so that the conversation fits the model's context window.
- Catalogue: the list of models, with their prices and limits, that is built into omp.
- Gateway: a server between omp and the model providers that offers its own list of models.
- Branch: a new line of a conversation that starts from an earlier message (not a git branch).
- MCP server: a program that offers tools to omp over the Model Context Protocol.
- `end_turn`, `refusal`, `max_tokens`, `cancelled`: the stop reasons that ACP gives a client at the end of a prompt. `end_turn` means a normal end.

For each setting named below, see `docs/settings.md`.

Windows is not supported.

## Before you upgrade

Read these first.

- 14 settings have new defaults, and 23 settings are gone or renamed (part 2, "Settings").
- When the new version saves a setting, it rewrites `config.yml` in a form that 18.18.6 reads differently. Back up `config.yml` before the first start, and do not let an old and a new omp share one profile (part 2, "Settings").
- Background services started from a print (`omp -p`), RPC or ACP session now stay after the session ends. A service started from an interactive session in a terminal ends soon after that session (part 2, "Background services and processes", and part 3).
- `xd://` tool devices are gone. Seldom-used tools, and tools from extensions and MCP servers, are now commands in the agent's `bash` (part 2, "Background services and processes").
- `agent: "seance"` and `/seance` are gone (part 3).
- Extensions built on the `@oh-my-pi/pi-tui` interactive components fail to load (part 2, "Background services and processes").
- `omp --no-tools -e <extension>` is refused (part 2, "Command line").
- `omp models` no longer runs API keys that are written as commands (part 2, "Command line").
- With sessions stored in files, a new session needs a writable `~/.omp/run/session-owners` (`$XDG_STATE_HOME/omp/run/session-owners` with XDG paths) (part 3).
- Programs that tools start run at CPU priority nice 10 (part 2, "Tools and the status line", and part 3).
- Wait until the input box is shown before you paste a very long text, 1,000 lines or more (part 3, "Limits named for this release").

## 1. What is better

### Rate limits and retries

1. A new setting, `retry.rateLimitMaxTotalDelayMs`, limits the total time that one turn waits after HTTP 429 refusals, summed over every model of the fallback chain. It is 0 (off) by default. A wait that does not fit is not shortened: the turn moves to a model that can answer now, or it ends with an error. For example, with three models where two refused with a stated wait of 301 s, the turn had its answer after 301 s with the setting, and none after 330 s without it.
2. When that limit ends a turn after a provider named a time, the error over ACP and RPC carries `retryAtMs`, so a client knows when to send again.
3. With an Anthropic subscription login, a refusal for lack of capacity now keeps the wait that Anthropic stated, in place of a guess of about 30 s. A later refusal that names no time keeps the time stated before.
4. With `retry.maxDelayMs` set low, a rate limit that asks for 60 s now ends the call at once with the HTTP status and a retryable flag. Before, the turn waited up to five times 60 s and looked hung.
5. In RPC mode, an `abort` sent while a turn waits after a rate limit that came in the middle of an answer now reports `aborted`, also after `/shake thinking`. The previous release reported an error there.

### ACP mode

1. A failed model call now ends the prompt with an error, not with `end_turn`. The error data holds the message, the provider, the model, `httpStatus`, `retryable`, an error code (for example `model_cooldown`) and `retryAtMs` where known. A refusal ends as `refusal`, a length limit as `max_tokens`, and a cancel by the client as `cancelled`.
2. A turn that asked no model at all is now an error: every model cooling down, the context too large, no usable way to reach a model, or the spending limit reached. A local slash command that needs no model still ends normally.
3. A provider failure whose text happens to contain a word such as "refused" is no longer reported as a refusal by the model. For example, an HTTP 503 "content filter service unavailable" is now a retryable error.
4. An answer with nothing in it (empty text, an empty body, only the end marker `[DONE]`, an HTML error page, or only reasoning) is now an error with `retryable: true` once omp stops retrying. Before, the prompt ended `end_turn` with no text.
5. A failed `/compact` or `/handoff` is now an error, with the HTTP status where omp knows it. "Nothing to compact", "Already compacted" and a mistyped command still end normally.
6. No line that omp sends to the client is longer than 4 MiB. Long answer text goes out in several chunks. A long tool call or permission request is shortened on its way to the client only, and the key `omp/wireTruncated` in the update's `_meta` field says what was cut; the model still gets all of it. The one exception: a tool call whose ID alone is longer than 4 MiB does not reach the client, and nothing says so. Before, one picture from an MCP server could make a line of more than 37 MB, and a client that stops at 10 MiB dropped the connection.
7. `session/load`, `session/resume` and `session/fork` now open a stored conversation in the directory that the request names, also when the conversation was recorded in another directory or that directory is gone. A lookup by ID no longer reads every stored conversation: with PostgreSQL and 3,000 other conversations it took 0.8 s, against 1.8 s before.

### Sessions and the session store

1. When the session store refuses a save, `/new`, `/resume`, `/fork` and a branch now keep you in the session and report the error. Before, omp left the session and lost the entry, and could lose the background jobs, the connections, the queued messages and the model's context with it. In the terminal, a typed `/new` that the store refuses shows the error and puts `/new` back into the input line; omp keeps running.
2. An entry that arrives while `/new` saves the session is now stored, where before the last such entry was lost. If the store refuses that save, the session stays, the model keeps the earlier conversation, and a message you queued still reaches it.
3. When a SQL store holds two copies of one conversation, omp now opens the copy with the newest turn. This holds for `--resume`, `--session-id`, `--continue`, `--fork`, the session picker, RPC `open_session` and `switch_session`, and ACP `session/load` and `session/fork`.
4. Closing omp after you started a new session, forked, branched or moved the session now waits for the earlier session's queued writes, its subagent transcripts included. Saving the session you are in is no longer held up by another session's slow write.
5. With `secrets.maskSessionStore: true`, a secret from one project's `.omp/secrets.yml` stays masked in the stored session after you move the session to another project (for example with `/move`), and after a fork. Before, the value was written in plain text from the move on.
6. `omp gc --blobs`, which deletes stored images that no session names, is repaired for SQL session storage. A large stored image that was split into parts, whose parts were split again, now reads back whole, and `omp gc` keeps every part that a transcript names. If you still run the previous release with SQL session storage, do not run `omp gc --blobs` with `--backfill-refs` or `--apply` there: it can delete images that a stored session still names. The same holds there for `omp gc --apply` when the setting `gc.blobs` is true.
7. In a resumed session that omp read only from its newest compaction on, `/todo` (all its forms) and `/share` now work. The previous release refused them with "Cannot walk a branch past the newest compaction's cut". `/share` uploads the whole session.
8. `/copy` in the view of a subagent now offers the messages of that subagent's session to copy, not those of the main session.
9. When omp hides secrets in a session that you share, `/share` now hides them in every text it uploads, except pictures and the IDs, types and times that hold the session together. The previous release hid them only in the fields it knew. For example, these were uploaded as they were: error messages of omp's side requests, messages from a parent agent to its subagent, and the resume record that omp stores with each compaction, which can hold copies of entries that extensions wrote. If you shared a session with the previous release, change any secret that could stand in such a text: everyone who has the link can read it. Sharing takes longer: with 300 MiB of text, a share took about 21 s with this step and 17 s without it.

### Compaction

1. When the model answers a compaction request with no text, or with only a tool call, omp now counts it as a failed try and keeps the conversation as it was. Before, omp stored the empty summary, reported "Compaction complete", and the older part of the conversation was gone for the model.
2. A compaction summary now counts the whole summary prompt, your own instructions included, before it decides how much room is left for the answer. A fixed minimum of 1,024 answer tokens no longer pushes the request past the window.
3. A request that asks for fewer than 1,024 output tokens now keeps that number. Before, Google and Bedrock calls without thinking were raised to 1,024.

### Terminal and input

1. A prompt you type and send with Enter while omp starts is now sent when omp is ready; in tests the previous release dropped it more than half the time. An Enter pressed in the last moment of the start, just before the prompt appears, now counts too.
2. During the start, Ctrl+D keeps a pasted text whole (the previous release damaged it from 100 lines on), and Escape or Enter keep it and send nothing.
3. A text that you paste while omp starts now keeps its line breaks more often: in tests with pastes of 20 to 5,000 lines, 54 of 72 arrived whole, against 12 of 72 in the previous release, which lost the line breaks in 59 of them. Part 3 gives the limit for large pastes.
4. Ctrl+G (external editor) and Ctrl+Z no longer wait until the history is drawn. On a terminal that reads 2,000 bytes a second, with a full redraw, the editor came after 1.3 s, against 9.5 s in the previous release.
5. `/pause` no longer hangs when another full-screen view opens over the pause view while that view is still opening.
6. When the terminal reads slowly (40 KB/s), or a long answer fills a 1,000-row screen, the last rows of the answer are now kept in the scrollback at exit. The previous release lost them.
7. The run clock in the status line counts a run up to its real end, also when the run ended while you looked at a subagent's view. Opening a subagent's view shows that subagent's own elapsed time.
8. In omp's built-in shell, `zcurses input` (full-screen zsh programs) stops writing a screen at the first part that failed, so a reader never gets the end of a screen without its start. Writing into a named pipe, it no longer keeps the pipe open after an interrupt, so the reader is not left waiting.

### Models and gateways

1. When a gateway lists models with a provider prefix, such as `anthropic/claude-opus-4-6`, `anthropic/claude-opus-4-7` and `openai/gpt-5.6-terra`, the catalogue model keeps its price, image input and reasoning levels after the list arrives, and picking it by name works. Before, it fell back to an entry priced at 0 with text input only, and the RPC command `set_model` answered "Model not found".
2. When a gateway lists a model alias but not the model behind it, the request now goes out under the alias and is served. The previous release sent the target's name and got HTTP 404 until you picked the model again or restarted omp.
3. Building the model catalogue no longer asks the npm registry for a Codex client version, so a start does not wait on that network call.
4. When Google's model list answers with a redirect to another server, omp no longer sends your Google API key (the `x-goog-api-key` header) to that server. The previous release sent it.

### Tools and commands

1. Programs that omp's tools start now run at CPU priority nice 10, so the interface and the model keep the CPU while a build runs. Beside 4 busy programs that omp itself started, one `/bin/true` call took 1.8 ms at the median, against 26.6 ms in the previous release.
2. A program that a tool starts no longer holds copies of the files that omp has open, and starting it no longer pauses omp. A cancel of a running command answered in 4.6 ms beside 4 busy programs and 8.8 ms beside 8, against 17.1 and 23.9 ms in the previous release.
3. `time -l` in the bash tool now reports the measured program's own peak memory (69.1 MB for a 64 MiB copy). In the previous release, `time -l` did not run (exit code 127).
4. `omp cleanse` started in a subdirectory now checks that directory and finds configuration and tools further up the repository (for example a parent `pyproject.toml` or `Cargo.toml`, or `node_modules/.bin` at the root). The previous release could print "Clean" over a real error there.
5. In a subdirectory of a repository, the git views (`git://diff`, `git://diff/staged`) now read paths from the repository root.
6. A reply to another agent whose name you wrote with other capital letters, or to an agent that had finished and is woken by the reply, now arrives as the reply you wrote. In the previous release such a reply could be lost, and the other agent got only the automatic message that omp sends when a turn ends.
7. On Linux, before omp takes over a browser that is already running, it checks the owner of the debugging port. A browser whose port belongs to another user is refused. The previous release drove such a browser.
8. Filling a field in the browser tool now ends with key events on the field, so pages that search as you type react to the fill.

### From upstream 19.4.8

1. Upstream's changes since 18.18.6 come with this release, among them: independent tool calls run in parallel; `omp -p` no longer sends the personality text; a full-screen terminal view with a pinned composer (`tui.screen: fullscreen`); encrypted stored sign-ins (`auth.encrypt`).

## 2. What changes in behaviour

### Settings

1. Settings that are new in 19.4.8 and that you are most likely to need: `tui.screen`, `input.continueShortcuts` (send only `.` or `c` to resume the agent), `input.confirmExit`, `input.confirmClear`, `input.confirmInterrupt`, `auth.encrypt`, `providers.webKeyless` (on by default: web search may use outside services without your key), and `lsp.workspaceDiagnostics`, `lsp.projectConfig` and `lsp.localBinaries` (on by default: these can run programs that the project names).
2. 14 settings have new defaults. To keep the old behaviour, put the old value in your `config.yml`. The two voice settings are the exception: the old local voices are gone, and omp replaces an old voice name with a new voice of the same accent and gender:

   | Setting | Previous default | New default |
   |---|---|---|
   | `composer.predictions` | `false` | `true` |
   | `eval.tools.enabled` | `true` | `false` |
   | `secrets.enabled` | `false` | `"auto"` |
   | `async.printWake` | `false` | `true` |
   | `grep.contextBefore` | `1` | `0` |
   | `grep.contextAfter` | `3` | `0` |
   | `task.maxRecursionDepth` | `2` | `1` |
   | `spotlight.thinking` | `"low"` | `"med"` |
   | `tts.localVoice` | `"af_heart"` | `"harper"` |
   | `speech.voice` | `"af_heart"` | `"harper"` |
   | `tui.titleSpinner` | `"braille"` | `"centered"` |
   | `treeFilterMode` | `"default"` | `"branches"` |
   | `model.toolCallLoopGuard.exemptTools` | `["wait"]` | `["wait", "vibe_wait"]` |
   | `bashInterceptor.patterns` | 10 rules | 10 rules; the `perl -i` rule is narrower |

   What this means in use:
   - `composer.predictions: true`: after each finished turn, an interactive session asks the model to predict your next message. Each prediction is one more billed request over the whole conversation.
   - `eval.tools.enabled: false`: eval cells (code that agents run with the `eval` tool) can no longer define tools for `task`, `agent()` or `workpool()`.
   - `secrets.enabled: "auto"`: secrets you paste or give with `@s:` are replaced by placeholders. The setting now takes `on`, `off` or `auto`; an old `true` or `false` is read as `on` or `off`.
   - `async.printWake: true`: `omp -p` stays alive after its last prompt while background jobs run, and starts a new turn for each job result, so a `-p` call with a long job can end much later. With `false`, a slow `bash` or `eval` call stays in the foreground, so no result is lost.
   - `grep.contextBefore` and `grep.contextAfter` at 0: `grep` returns only the matching lines. The agent may need more `read` calls.
   - `task.maxRecursionDepth: 1`: a subagent can no longer start subagents of its own, and it does not get the `task` tool.
3. 23 settings are gone or renamed: `enabledProviders`, `images.autoResize`, `tui.completeScrollback`, `display.hideToolActivity`, `providers.antigravityEndpoint`, `codexResets.autoRedeem`, `claudeResets.autoRedeem`, `computer.backgroundFallback`, `tools.speculativeExecution.enabled`, `tools.speculativeExecution.maxInFlight`, `tools.xdev`, `tools.xdevDocs`, `tools.xdevInlineDevices`, `tools.xdevNotices`, `eval.envPassthrough`, `task.file`, `skills.enableCodexUser`, `skills.enableClaudeUser`, `commands.enableClaudeUser`, `commands.enableOpencodeUser`, `ida.enabled`, `ida.maxOpen` and `ida.idleCloseSec`. omp carries three of them over: `codexResets.autoRedeem` becomes `codexResets.autoRedeem5h` and `codexResets.autoRedeemWeekly`, `eval.envPassthrough` becomes `eval.envPassthrough.names` and `eval.envPassthrough.prefixes`, and `tools.xdev*` becomes `tools.commands*`. Check the others by hand.
4. When the new version saves any setting, it rewrites the profile's `config.yml` in its own form. Files named in `PI_CONFIG_FILES` are not rewritten. If you then go back to 18.18.6, it reads eight keys differently: `claudeResets.autoRedeem`, `codexResets.autoRedeem`, `computer.backgroundFallback`, `display.hideToolActivity`, `images.autoResize`, `secrets.enabled`, `speech.voice` and `tts.localVoice`. For example, 18.18.6 reads `secrets.enabled: "on"` as off. After a roll-back, check these keys, and do not let an old and a new omp share one profile directory.
5. Further new defaults that change what happens:
   - `providers.cacheWarmingStrategy: auto`: during a long tool call, omp may compact the conversation before the prompt cache runs out, once the prompt has 150,000 tokens or 60 % of the window, whichever is smaller. `keepalive` keeps the previous behaviour (refresh the cache, never compact).
   - `task.crossInstance: true`: every interactive or RPC session joins a room with all omp sessions of your user on the machine. They can read each other's agent outputs and send each other messages that wake an agent (at most 20 per sender in 10 minutes). Set `false` to keep a session apart.
   - `commit.enabled: true`: adds a `commit` helper to `eval` and a `/commit` command that commit only the lines this agent wrote, and tells every agent to use them in place of `git add` and `git commit`.
   - `bash.reapBackground: true` in interactive sessions: when the main agent stops, omp lists the processes that its `bash` calls left running with `&`, starts one more turn, and kills them when the session ends. Print, RPC and ACP sessions have this off.
   - `mcp.shared: true`: MCP servers run under one background process for your user and are shared between sessions. A server with no open request and no resource subscription stops after 5 quiet minutes (`mcp.idleStopMinutes`). A server of an older protocol version that already holds session state stays until that background process stops it.
   - `disassembler.backend: auto` (replaces `ida.*`): when the IDA disassembler is not installed, omp downloads the Ghidra disassembler and a Java runtime the first time it analyses a binary.
   - `tui.renderEmbeds: true`: the model may show pictures and web pages with `<img>` and `<iframe>`, and the terminal loads those addresses, also remote ones.
   - `browser.webkit: true`: browser tabs use omp's own WebKit engine; where no browser is installed, omp downloads it to `~/.o2/lib/abkit` before it tries Chrome.
   - `pty.notify: on`: a terminal notification when a console (`bash` with `pty`) waits for your input.
   - `tools.intentTracing`: in print, RPC, ACP and SDK sessions, tool calls no longer carry the short purpose field `i` (a few words on why the tool is called) unless you set it to `true`.
6. `task.pendingJobs` (new) decides what a subagent does when it ends its turn while one of its background jobs still runs. With the default, `handoff`, the subagent reports at once, without the job's result, and the parent gets the result when the job ends. With `block`, the subagent gets one reminder and then waits, sending no model requests, until the job ends (4 requests in all for a 30-second job in a test).
7. `wait.idleTimeout` (new, default `ladder`): a `wait` with nothing new returns after 5 s, then after 4 minutes or more. Each return costs a request.

### Background services and processes

1. Background services now run under one daemon for each user of the machine. Its process is `omp __omp_worker_daemon` (before: `omp __omp_worker_daemon_broker`, one for each project), and each service runs under `omp __omp_worker_shell_process`. Stop a service with `omp ps stop <id>`. Services started from a print (`omp -p`), RPC or ACP session now stay after the session ends (a configuration file cannot change this); 18.18.6 ended them within seconds. The next session sees such a service under `proc://`, and starting one with the same name replaces it. A service started from an interactive session in a terminal still ends soon after that session (part 3). Scripts that find or stop services by the old process name must change.
2. `xd://` tool devices (paths that an agent wrote to in order to call a tool) are gone. Tools that are seldom used, and tools from extensions and MCP servers, are now commands in the agent's `bash`, for example `mcp__<server>__<tool>`; `<tool> --help` shows the schema and `<tool> --json '…'` runs it. Agents without `bash` keep these as direct tools. A tool command wins over a program of the same name on `PATH`; to run the program, use its full path.
3. For extension authors: in a new session, the session file does not exist yet while extensions handle `session_start`; call `sessionManager.ensureOnDisk()` if you need it. A session that ran only an RPC `bash` command is no longer saved.
4. For extension authors: the `@oh-my-pi/pi-tui` interactive components are gone, and extensions built on them fail with "Failed to load extension". `visibleWidth` moved to `@oh-my-pi/pi-tui/text/width`. When `PI_CODING_AGENT_DIR` is set, custom agents are read from `$PI_CODING_AGENT_DIR/agents`.

### Command line

1. `--no-tools` together with `-e`, `--extension`, `--hook` or `--trusted-extension` is refused before any request, with exit code 2. Use `--tools=` (an empty list), which works in both versions. `--no-tools` also loads no MCP server and no custom tool from your configuration.
2. Plain `omp models` and `omp models find` no longer run an API key or header that is written as a command (`apiKey: "!cmd"`), and they use the stored model lists; a list that is not stored yet or is out of date is asked from its provider. A script that asks `omp models` whether such a key works reads it as missing. Use `omp models refresh [provider] --json` to run the command keys and ask the provider.
3. Gone: `omp gc --backfill-refs`, `omp ps --global`, and the `omp browser-relay` server. New: `omp debug`, `omp mv` and `omp secrets`. A script that passes one of these words to omp as a prompt now starts the command.
4. The first start of the new version rewrites `~/.omp/browser-relay/extension` when that folder holds an extension, so the extension that Chrome loaded is replaced. Make the folder read-only if you keep the relay on 18.18.6.

### Models and gateways

1. At a gateway, a model is offered with the bundled catalogue values until the gateway's first model list arrives; from then on the list decides. So before the list arrives, omp can offer a model that the gateway does not serve, and a request to it fails there. A model's limits and abilities come from the first list after the start; a later list in a running session no longer changes them. Pick the model again, or start omp again, to take newer values. A model you picked before the first list arrived takes that list's values when it comes.
2. A model that a gateway lists under the provider's prefix (for example `openai/gpt-4o-mini`) is offered as a model of its own under the listed name, without the catalogue row's limits and prices, and the catalogue row stays available under its exact name. The model picker and `omp models` show both rows, and a pattern such as `anthropic/*` matches both.
3. Model catalogue differences from the previous release: `gpt-5.6-sol` has the input / output price 5 / 30 here and 4 / 20 before; `gpt-6.2-sol` costs more above 272,000 tokens; `gemini-4-neon` no longer offers the `minimal` reasoning level; `gpt-5.6-terra` has a context window of 1,050,000 tokens here and 922,000 before. See also the price note in part 3.
4. omp sends `stream_options.include_obfuscation` only to OpenAI's own endpoint, as the previous release already did. A proxy that is configured under the `openai` provider and refuses this option answers again; the release of 26 December ended there with "400 The 'stream_options' parameter is only allowed when 'stream' is enabled." A provider of your own that points directly at api.openai.com no longer sends the option that turns off stream padding, so its padding comes back; nothing fails and no model of the catalog is affected.

### Tools and the status line

1. Programs that tools start (the bash tool, consoles, `!` commands, background jobs, subagent shells and omp's helper programs) now run at CPU priority nice 10; the previous release did not lower it. If you start omp at a weaker priority than 10 (for example `nice -n 15 omp`), its programs keep that weaker value. `omp bash`, `omp sh` and `omp zsh` keep the priority they started with.
2. omp now records which files the programs started by the bash tool change, and reports them. When omp holds 4 GiB of memory, one `/bin/true` call takes about 5 ms longer at the median than in the previous release. Part 3 gives the limit on how many such programs can run at once.
3. In a repository where `git status` takes 4 s, a branch that you check out with a tool call or a `!` command appears in the status line about 4 to 5 s later; the previous release watched the HEAD file and showed it within 1 s. In a fast repository, the status line runs `git status` every 5 s while prompts arrive (the previous release: every 12 s).
4. While the main session waits for a subagent's background job, it shows the working sign and "Waiting for background job", where the previous release showed it as idle.
5. Pressing Ctrl+G while an external editor is already open now gives "Warning: Failed to open external editor: the terminal is already handed to another program" and keeps your draft, in place of a second editor.
6. Tools that an extension turns on while a goal (set with `/goal`) runs stay on after the goal ends; the goal removes only the tool it added itself.

### Retries and errors

1. `retry.maxDelayMs` now also limits each wait of OpenAI (chat completions, Responses, Azure), Google, Kimi Code and Synthetic calls. At the default (5 minutes) nothing changes. With a value under 60 s, a turn can now fail where it used to wait and succeed (`omp -p` exits 1).
2. With `retry.rateLimitMaxTotalDelayMs` set, a cooldown that another session of the same omp recorded (a subagent, or a second client session) counts against the turn, and can end a turn that no provider refused, with no request sent. Error texts then say `rate-limit: 429 …` in place of `error: 429 …` and name the setting. Saved session files can hold a new optional key, `rateLimited`, on cooldown entries; a program that reads them should ignore keys it does not know.
3. When the context is really full and every summary fails, each prompt now ends with an error until the conversation fits again, in place of going on with a cut history. With the default retry settings this took about 98 s for the first prompt and 147 s for the second. RPC `compact` then answers `success: false`, and `auto_compaction_end` carries an `errorMessage`.
4. Without `--resume-in-cwd`, `--session-id <id>`, `--resume <id>` and `--continue` run in the directory where the newest copy of the conversation was recorded, if that directory still exists. Add `--resume-in-cwd` to stay where you started.
5. If the newest copy of a conversation names a model that this machine does not have, RPC `open_session` answers "Could not restore model …". Send the request with `provider` and `modelId`.
6. In RPC mode, a prompt that was dropped before any turn took it now reports `aborted`, so the client can send it again.
7. `/delete` still deletes the session when the store refuses to save its last change; unlike `/new`, it is not refused.
8. When a refused `/new` keeps the session, the error also says that your background jobs were stopped. If new entries keep arriving while `/new` saves, omp stops after four tries with "This session was not left, because it is still being written to. Repeat the command."

## 3. Known limits

### Limits named for this release

1. A paste of about 1,000 lines or more in the first seconds after the start can send itself in parts. In tests through a terminal multiplexer, with 12 tries for each size, this happened in 18 of 72 tries: 0 of 12 at 20 and at 100 lines, 1 of 12 at 300, 2 of 12 at 1,000, 5 of 12 at 2,000 and 10 of 12 at 5,000 lines. In the previous release it happened in 1 of 72, at 5,000 lines only. Wait until the input box is shown before you paste a very long text. An early paste of 1,000 lines or more can also arrive as 2 to 4 separate pastes, and a line can be cut in two where a new paste starts.
2. With sessions stored in files, a new session does not start when omp cannot write `~/.omp/run/session-owners` (`$XDG_STATE_HOME/omp/run/session-owners` with XDG paths), for example on a full disk. The previous release started. Resumed sessions, `--no-session` and the SQL store are not affected.
3. A background service started from an interactive session in a terminal now ends 5 to 25 s after that session ends, also while another session of the same project still uses it. In 18.18.6 it lived until the last session of the project ended. To keep a shared service after the session that started it ends, run `omp ps mode <id> persist`.
4. `agent: "seance"`, its `sourceSession` parameter and `/seance` do not exist in this version; a call fails with `Unknown agent "seance"`. To read an earlier session, give an ordinary `task` agent `read session://<session id>`. Old transcripts stay readable, but earlier consults cannot be revived. The new version also does not resolve `artifact://N` links inside sessions that older versions wrote.
5. When a provider refuses a compaction request because the requested output does not fit, the retry finishes, in the ordinary cases measured, where the previous release finishes, and fails where it fails. Three corrections for this come in the next release. The known differences until then:
   - After such a refusal, the retry can ask for more output than the refused request did. The previous release does not retry there and fails.
   - With a Bedrock model that has a thinking budget, a compaction can fail when so little room is left that the thinking budget falls under Bedrock's minimum of 1,024 tokens. Measured with a 200,000-token window: it needs about 51,000 tokens of context beside the history (system prompt and tools) and a total within a band of about 1,000 tokens (3 of 37 sizes, 197,600 to 198,400). The previous release finishes there.
   - With an Anthropic OAuth login and about 40,000 tokens or more of context beside the history, a compaction sends more requests that the provider refuses before one succeeds: 161 refused of 1,009 requests in 312 cases, against 91 of 897 in the previous release. Every case finished.
   - When omp reaches a model through a gateway on omp's native transport, the gateway looks the model up in its own catalogue, so an output limit that omp lowered for a compaction does not reach the provider.
6. With `secrets.maskSessionStore: true`, a subagent's stored transcript is masked only with the `secrets.yml` of the subagent's own directory. Masking also adds up: words from a project you worked in earlier stay masked in a later project. A secrets file that omp never read cannot be masked, and sessions that an earlier version stored in plain text are not repaired.
7. Every program started from a tool gets nice 10. This has limits:
   - omp sets the priority just after the program starts, so the program's first instructions run at omp's priority. Beside busy CPUs, a child whose parent had already ended often keeps the normal priority (about half the time in a test).
   - omp looks at no more than 500 processes and threads of a command; the others keep their priority.
   - Processes are found by number, so after a number is used again, another program of the same user can get the lower priority.
   - The short shell that omp starts to read your shell settings, the locale program, and a check for a compression program keep omp's own priority. So do JavaScript `eval` cells in the rare case that omp runs them on a thread.
   - It works on Linux only.
   - A program that starts with a nice value of 10 or higher keeps it, also when omp runs as root.
   - Beside busy programs that omp did not start, a start costs more than before: about 26 ms beside 4 and 71 ms beside 8 at the median, against 12 and 34 ms in the previous release.
8. For models with a very large context window, compaction now starts at 690,000 tokens. A model with a 1,000,000-token window compacts at 690,000 in place of 850,000. Context windows up to about 812,000 tokens are not affected. To go back, set **`compaction.thresholdPercent: 85`**.
9. 682 of the 5,507 models that both releases list have other prices here than in the previous release. All of them equal upstream's prices.
10. `/new` and a branch from the start of the conversation check once more, in the step that leaves the session, whether an entry arrived after the final save, and stay if one did. `/resume`, `/fork` and other branches do not check again in that step, so an entry that the store refuses in that moment can be lost.
11. These are not in this release:
    - four connections to the SQL session database for each omp process: each process still uses at most two;
    - the Biome repair that runs Biome only in the file's own project, with limits on time and memory (see the Biome note below);
    - a repair that ends a retry sequence exactly once, and never another sequence's retries;
    - a repair for a terminal start that stopping omp can leave hanging.
12. omp records the file changes of each program it starts (part 2). Each running program costs omp one open file and one thread. At the usual limit of 1,024 open files, about 450 programs can run at the same time, against about 850 in the previous release, which records no file changes. Near that limit some programs run without this recording, and nothing in the result says so: at a limit of 128 open files, 107 of 1,308 written files were not reported (an earlier build of this release missed 18 of 1,297). If you start many programs at once, raise the limit before you start omp, for example with **`ulimit -n 4096`**. Under gVisor (a sandbox kernel that some container hosts use) no program is recorded at all.
13. The Biome language server (a linter and formatter for JavaScript and TypeScript) runs in this release without these parts: it does not end Biome's whole process tree; it does not run Biome in the project's root directory; it does not write formatted text back; and a lint that ran out of time can look like a clean one. When a lint runs on a worker thread, the result of its clean-up step is lost.
14. In a very large session (1.6 GB in the test), a message sent right after a compaction and a display reset (Alt+L) can wait about 0.7 s (1.8 s in one of four tries), against about 0.4 s before. In a session a tenth of that size it waits 12 ms.

### Rate limits and retries

1. With `retry.rateLimitMaxTotalDelayMs` off (the default), a provider that keeps refusing with HTTP 429 can hold one turn for hours: about 28 hours in the worst measured case. Set the setting to bound the turn.
2. `retry.rateLimitMaxTotalDelayMs` does not count waits that the Codex, Google, Bedrock, Ollama, Cursor and Factory Droid connections make inside one request, nor waits of compaction and of other helper requests. It is not a clock limit for a prompt: tool time does not count, and each answer starts the count again.
3. When a provider asks for a longer wait than `retry.maxDelayMs`, the first error carries no `retryAtMs`; the next prompt answers `model_cooldown` at once, with `retryAtMs`.
4. The ChatGPT login, Bedrock and Ollama connections keep their own fixed waits and do not read `retry.maxDelayMs`. Azure sends a failed request once more after half a second, whatever the setting says.
5. An OpenAI Codex stream has two retry limits, one inside the other: one turn can send up to 36 requests before it ends with an error. The previous release does the same.
6. In RPC mode, `abort_retry` does not stop a 429 wait inside the provider connection, and the turn goes on; use `abort`. The previous release does the same.

### ACP and RPC mode

1. In RPC mode, a prompt sent while an extension command still runs is answered only when that command ends. The prompt is not lost, but if the command never ends, that prompt and the next one get no answer, and results of background jobs and messages from other agents do not reach the model in the meantime. In ACP mode, a cancel next to such a command leaves the next prompt unanswered. The previous release answered each prompt at the end of its own turn.
2. In ACP mode, a turn that did its work can still end as an error with `retryable: true`, when the last answer or the answer to an automatic follow-up is empty. Do not repeat a turn that already saved its result; send a short, different text. After a turn that ended because every model was cooling down or no route was usable, the prompt is already in the conversation, so sending it again adds it twice.
3. In ACP mode, a few rare turns still end `end_turn` with no answer, for example when the model returns only encrypted reasoning or only the results of tools that the provider ran itself; the previous release has these too. When an extension or omp itself stops a turn, the client gets `cancelled` although it did not cancel. `/retry` after an empty answer says "Nothing to retry"; send a short, different text in its place.
4. In ACP mode, nothing starts a turn except a prompt from the client: a message from an extension or the end of a background job waits for the next prompt, and a prompt sent while the agent runs a turn of its own is refused as busy (`-32003`) and not kept. A client cannot choose the session ID. MCP servers that speak over the ACP connection are refused. The previous release has these too.
5. A tool or extension handler that awaits `ctx.abort()` or `ctx.compact()` from inside a tool or a `tool_result` handler hangs its own turn, in every mode. Awaiting them in `turn_end`, `message_end`, `session_stop` or `agent_end` is safe. The previous release has this too.
6. In RPC mode, a prompt whose model answer stayed empty after omp stopped retrying still ends with `status: "completed"`; only `auto_retry_end` with `success: false` shows the failure. A conversation that has no copy recorded in the directory where omp runs is still refused by `open_session` and `switch_session`.
7. On PostgreSQL, reopening a conversation right after its program was killed can take about 26 to 35 s while the old program's hold on the conversation runs out; give the start a longer time limit. If another live omp holds the conversation, a second one waits about 36 s and then goes on under a new ID, or exits when `OMP_SESSION_EXCLUSIVE=1` is set. The old program keeps working while the new one waits: in tests it made 2 to 3 more model calls.

### Sessions and storage

1. When the session store refuses an ordinary entry while you leave a session, that entry is still lost and only reported. On SQLite a second `/new` can leave the session and report an error at the same time. The previous release has the first case too.
2. A session switch waits for the session's pending writes without a time limit, so a store that never answers holds the switch; after four passes it goes ahead, and a later failed write of the old session can be lost. If the session database stops answering, `/new`, `/resume` and `/fork` finish only when it answers again.
3. If you delete the current session (`/delete` in the terminal, or `/session delete` over ACP) and a new session starts at once, a late line that a subagent of the deleted session writes can be lost. The previous release does not have this.
4. A session's close waits until its own busy subagents stop writing; a subagent that wrote a line every millisecond held a close for 13.1 s. At exit a 10-second deadline ends the wait, and a write still queued then is lost. With a session storage module of your own that cannot wait for the writes of one session alone, a close waits for the whole store and reports only the first refused write.
5. With sessions in SQL, every session listing reads the index of the whole store. With 100,002 stored session files, the first listing took 0.92 to 0.95 s, against 34 ms in the previous release, and later ones 92 to 145 ms, against 2 to 3 ms. Export and restore also read the session's list of paths again (SQL and Redis only).
6. With sessions in files, if omp dies again after restored subagents retried their turns, the next `--restore` starts them and each ends at once with "Subagent ended without a final message". If omp dies after it marks a restore as started but before its records are stored, the next restore brings back none of them. The previous release does the same. With sessions in a SQL store all of them come back.
7. A `task` call with a very large output schema costs more memory than before: with a 19.2 MB schema, each call added about 230 MB, against about 175 MB in the previous release.
8. A parked subagent whose recorded directory no longer exists does not come back after a fork or a resume.
9. An entry that the session database refuses because of a lock is stored with the next write or when the session closes, without a message; a crash before that loses it. The previous release does the same.
10. If you bind a key to `app.session.new` (no key is bound to it by default) and the store refuses the save when you press it, omp ends. A typed `/new` keeps omp running.
11. Four rare cases lose an entry, in this release and in the previous one:
    - With sessions in a SQL store, when omp cannot read the session back while it recovers from a write conflict, it takes the session for one that another program replaced: it goes on under a new session ID, or exits when `OMP_SESSION_EXCLUSIVE=1` is set, and the entry it was writing is not stored.
    - An entry that an extension records while a session switch loads its target is lost when the store refuses it and the switch then fails.
    - After a failed switch puts a session back on a file that omp had moved it away from, a later write conflict on that file is retried without reading the file, and the entry is not stored.
    - When the answer to a new session's first save is lost although the save succeeded, the session's later entries are refused and not stored.

### Terminal and input

1. When you press Ctrl+G or Ctrl+Z, omp first hands over up to 8 KiB of output that the terminal has not yet read, so the editor or shell can start later: about 5 s on a terminal that reads 2,000 bytes a second, and about 41 s at 200 bytes a second. If the terminal reads nothing at all, the editor starts only when it reads again. The previous release gave up in that case and could write its bytes into the editor's screen.
2. While omp starts, only a single line with one Enter behind it is sent. A prompt of several lines, or one you changed after its Enter, waits in the composer until you press Enter again; from 100 pasted lines on, the first Enter answers the paste menu and the second sends.
3. A short text pasted in the first moment of the start that ends in a line break is sent as a prompt: at that moment a pasted line break and a typed Enter are the same byte. One pasted line that ends with a line feed and arrives in the first 0.2 s can be sent this way; the previous release never sent it.
4. If an early paste rests for more than 250 ms exactly behind its first line break, that first line is sent. A lone line break that arrives more than 250 ms after the text before it counts as Enter. If you press Enter on a typed line and a marked paste opens within the last moments of the 250 ms wait, the typed line is sent and the paste stays, whole and unsent.
5. omp asks the terminal for its version at the start. If the answer is cut in two just before its space and the rest comes more than 20 ms later, the rest of that answer (for example ` 3.4`) stays in the composer text. Nothing is sent.
6. A typed line whose Enter is followed at once by a large paste is sent alone; the paste stays whole in the editor. Ctrl+C within the first 0.03 s behind a two-line paste can quit omp in place of clearing the draft; this happens less often than in the previous release.
7. Text that you type while the paste menu (the window that offers to paste inline) is open is lost: it does not appear on the screen, and the next Enter chooses an entry of the menu. The previous release does the same.
8. After a start or a full redraw, only the newest 335 turns are drawn on screen again; older rows are not on screen. The previous release shows all of them.
9. If the terminal stops reading and reads again more than about 2 s after you quit, the last rows of a long answer are missing from the scrollback. The previous release keeps them. If the terminal never reads again, omp does not finish exiting within 40 s, as before.
10. A branch that you check out in another terminal while omp is idle does not appear in the status line until your next turn or command. The previous release updated it by itself within about a second. If the run goes on after a tool checked out another branch, the old branch can stay on screen until a turn ends at least 5 s after the last read, or until the run ends; a `!` command is read at once.
11. While an extension command runs, the "Working…" row stays on screen, also after the answer to your message is there.
12. On macOS, with more than 64 KiB of screen in one update, after an interrupt that closed the old output while its write was not finished, the next `zcurses input` writes the rest of that screen to the new output. The previous release does the same.
13. In the view of a subagent, three things still do not work as in the main view: showing the goal and the plan after a restore that failed, the turn menu, and Spotlight. The previous release has these too.

### Models and gateways

1. At a gateway, the catalogue row of a prefixed model is sent under its plain name, so a gateway that accepts only the prefixed form must be addressed with the listed name. If a gateway lists only the prefixed form of an alias, picking it answers "Model not found".
2. `gpt-6.3-astra` needs its own entry in `models.yml` to keep its price, image input and reasoning levels, and `gpt-6.3-astra` as a short name picks another model whose name starts the same way.
3. If an extension picks a changed copy of a model (for example with a smaller output limit) before the first model list arrives, the listed values replace the changed ones when the list comes. The previous release has this too, at every list.
4. Every request now carries the `goal` tool (about 1,300 characters), also when no goal is set, and about 1,900 characters of browser rules. Only `goal.enabled: false` or `browser.enabled: false` takes them out.
5. A Fireworks model that a model list names with the prefix `fireworks/`, for example `fireworks/kimi-k2.7-code`, is requested as `accounts/fireworks/models/fireworks/kimi-k2p7-code`, with the prefix twice. A model that the list names by its full name (`accounts/fireworks/models/…`) is requested correctly. The previous release does the same.
6. When a model has its own routes for different reasoning levels, picking the high route by its name (`--model fireworks/<high route>`, or `--provider fireworks --model <high route>`) sends the request to the route of the default level. To use the high route, add `:high` to the model name, or pick the model through a role. The previous release does the same.

### Tools

1. Three kinds of file change are reported wrongly: a write through a symbolic link, and two cases where the program's parent has already ended on a machine that limits process inspection.
2. With `bash.reapBackground: true` (the default in interactive sessions), omp reads the environment of every process on the machine after a turn, on its main thread. On a machine with many processes this can take a long time; set it to `false` if the screen stops for long after a turn.
3. The background daemon accepts a request from a program of your user that runs under the name `omp` with the daemon's arguments, so such a program can act for one of your live sessions.
4. The owner check for a running browser works on Linux only. If the system socket table cannot be read, or holds no row for the port, omp takes the browser over as before. When omp starts a browser of its own, another user's program can take the chosen port first, and omp then drives whatever answers there. The previous release has these too.
5. `omp cleanse` in a subdirectory still fails for checkers that do not look in the directories above for their configuration, such as Maven and `dotnet build`.
6. A tool call that you cancelled, or a Python cell that you stopped, can still be moved to the background and keep running. When omp exits, it waits at most 3 s for messages to other agents that are still on their way, and the queue of such messages has no size limit.
7. In a batch of subagents, when a later item turns out to be invalid, an earlier valid item may already have started; it is stopped, but its work is not undone.
8. The write tool, or a command in the embedded shell that writes to or deletes the file, can still damage a SQLite database that another program holds open, as in the version before.
