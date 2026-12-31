# Changelog

## [Unreleased]

### Breaking Changes

- `SqlSessionStorage` refuses a `maxBlobBytes` under 128 bytes (two part keys), and on MySQL and MariaDB a `max_allowed_packet` that leaves less than 128 bytes past its 1 MiB of headroom: under 128 a parted blob's list of parts could be exactly as long as the blob, and the reader gave the list back as the blob.
- `SessionStorageBackend` reads now return title metadata with the stored bytes: `readFull` returns `{ text, title }` (or `null`), `readSlices` returns `[prefix, suffix, title]`, and `readFrom` accepts the whole-number untitled offset/count and a titled `{ start, maxBytes }` window and returns `{ bytes, size, title }` (or `null`). `loadIndex` rows now hold only `path`, `size` and `mtimeMs`.

### Added

- Set `session.captureProviderRequests: true` to keep screened HTTP and Responses WebSocket request bytes for replay, with a capture status on the assistant turn. An interrupt keeps every reply that ended before it in the journal, also while a capture settles.
- A `before_agent_start` handler can set `replaceSystemPromptPrefix` with its `systemPrompt`. When the override differs from the previous run's, a prefix-bound OpenAI Responses, Azure OpenAI Responses or OpenAI Codex model replays no reasoning from the replies before it, also after a resume and in side requests and remote compaction. A `before_provider_request` hook that changes such a request's previous response ID (adds one, swaps it or removes it) makes the request fail.
- `session.storage: sql` (or `OMP_SESSION_STORAGE=sql`) keeps sessions in PostgreSQL, MySQL/MariaDB or SQLite instead of JSONL files, with resume, `--continue`, the picker, `/resume`, forks, exports and subagent transcripts. `session.sql.dsnFile` (or `OMP_SESSION_SQL_DSN_FILE`) names the file that holds the connection URL; a database that cannot be opened refuses the start and never falls back to files. `OMP_SESSION_SQL_CREATE_TABLE=0` opens the store without making tables. Features that read session files on disk (`omp stats`, `/stats`, `/trace`, `archive` transcript scans, `omp gc --compress`, `--strip` and `--archive`, `/join`) refuse with the reason.
- A SQL store claims each session it writes in its database, so a second live process moves to a session of its own instead of writing the same transcript. A clean exit gives the claim back; a killed process's claim expires after 30 s.
- `OMP_SESSION_EXCLUSIVE=1` keeps the session id a launcher passed: a session another process still holds after 35 s, a lost claim or a file another writer changed ends the process with exit status 1 instead of moving the session to a new id.
- SQL storage keeps the images and audio a session references in a table beside it, so a session resumed on another machine has them.
- `secrets.maskSessionStore` (off by default) replaces the secret values the agent holds with markers such as `[REDACTED:env:NAME]` in everything written to the session store: entries, titles, drafts, collab replicas, `/btw` history and subagent output files. A share (`/share`, `omp share`, a custom share script) is masked the same way, also with `share.redactSecrets` off; `/export` is not. The live session keeps the values.
- `--resume-in-cwd` opens a session named by `--resume` or `--restore` with the launch directory for its settings, context and tools, and leaves its file where it is.
- Long sessions keep only the entries the model context reads whole in memory; the bodies of older entries go to a private temporary file, or to compressed memory where none can be made, and are read back on access.
- Redis's path index is off by default. Before calling `RedisSessionStorage.enablePathIndex({ client, prefix })`, upgrade every writer of the prefix to an index-maintaining build, grant every writer's Redis user the index keys and the commands its write scripts require, then restart every writer process or wait for every operation begun before the grant to finish. Keep those builds and permissions throughout filling and while enabled. Before an older build writes the prefix again, run `RedisSessionStorage.disablePathIndex({ client, prefix })`; before narrowing a writer's Redis user to the base's keys, run that step, restart every writer process while its user still holds the index's keys, and only then narrow each writer's user.
- `omp gc --blobs --backfill-refs` writes all stored sessions' blob references and marks them complete, even without `--apply`. Later sweeps read references instead of stored transcripts, preserve transitive blob parts and keep local blob files absent from the SQL blob table. References also cover images that the blob table does not hold yet, so a marked sweep keeps such an image once it is uploaded. Upgrade every writer first, Legion importers included, to a build that keeps those references, and only then run `--backfill-refs`; the published 19.4.8 build and older Oh My Pi builds, and older Legion importers, omit them and can lose a later-uploaded image after the mark.
- Session storages can implement `readChunks(path, fromByte?)`; indexed backends can implement `readChunks` and `writeFullStream` as SQL storage does, so long transcripts load and rewrite without one whole-transcript string.
- Indexed backends can implement `appendBatch(path, lines, mtimeMs, expectedSize?)`. A batch that stored no lines throws `SessionAppendBatchRolledBackError`, after which the store retries the lines individually.
- Session storages can implement `waitForAppendAdmission(signal?)`. Indexed stores pause turns above 64 MiB of that store's queued appends and warn after a 10-second wait; another store never holds admission, and writers still queue their lines.
- Session readers replay entry patches in activity rows, picker previews and status, memory extraction, parked-agent metrics, RPC subagent messages and collab replicas. The Agent Hub's transcript viewer replays them across read windows.
- The SDK exports `applyToolResultPrunes` and `applyEntryPatches` for consumers of raw session entries.
- Extensions can run text as if the user typed it with `pi.sendUserInput(text, { deliverAs?, tag?, origin? })`: `/skill:<name>`, headless built-in slash commands, extension and custom commands, file slash commands and prompt templates run as they do in RPC mode, and the call reports how the text was handled ([#14323](https://github.com/can1357/oh-my-pi/pull/14323) by [@sjawhar](https://github.com/sjawhar)).
- A `tag` given to `pi.sendUserInput` stays on the message the input submits, through the queue, an interrupt and a saved session, so a bridge can match it on `message_start`. Tagged input is never handed back as editor text: Esc records it in the transcript, and Alt+Up and RPC `remove_queued_message` step over it ([#14323](https://github.com/can1357/oh-my-pi/pull/14323) by [@sjawhar](https://github.com/sjawhar)).
- Extensions can take tagged input back while it waits with `ctx.withdrawQueued(tags, { forInterrupt? })`, which also reports the tags a run had already taken ([#14323](https://github.com/can1357/oh-my-pi/pull/14323) by [@sjawhar](https://github.com/sjawhar)).
- Extensions can set `tag` on a `pi.sendMessage` card and take the card back with `ctx.withdrawQueued` while it waits, including cards held for the next turn, by a session switch or by a plugin reload. `ctx.withdrawsQueuedCards` is `true` where that works.
- Custom messages and custom transcript entries keep the caller's optional `tag` when a session is reopened ([#14323](https://github.com/can1357/oh-my-pi/pull/14323) by [@sjawhar](https://github.com/sjawhar)).
- Extensions can read the session's turn, background job count, and next managed timer deadline with `ctx.pendingWork()`. The top-level session, which owns the async job manager, counts every agent's running jobs and pending job results, its subagents' included; a subagent's session counts only its own.
- A prompt that no model can serve ends with a reason a host can act on: RPC `prompt_result` and ACP errors carry `code: "model_cooldown"` with the model's `route` and `retryAtMs`, or `code: "no_route"`, and `agent_end` carries the same `stop`.
- RPC `get_state` reports `requestedModel`, the model the session asks for, beside `model`, the one that serves, and `thinkingLevel` is the effort `model` runs at.
- Extensions can report a model's failure with `ctx.models.recordFailure(model, { reason, untilMs? })`, so the session's next run uses its fallback, and read `ctx.models.cooldownUntil(model)`.
- Extensions can list and wake the session's subagents with `pi.agents` (`list`, `get`, `ensureLive`, `prompt`): a parked or killed subagent, or one from before a restart, takes messages again. An ACP session refuses one from before a restart, with the reason.
- A `tool_call` handler can return `deadlineMs` to bound execution, excluding approval waits. The smallest handler deadline applies; expired calls abort and return one error even when the tool ignores its signal. Direct wrapper dispatches, mounted tool commands and Cursor calls use the same deadline.
- `retry.fallbackNotice` (off by default): after a fallback, and again after the return, the model is told in a hidden note which model it stands in for and why.
- `retry.rateLimitFallbackMaxContextTokens` (100,000 by default): a session's own rate limit does not move it to another model while its context is larger. The turn retries on its model within `retry.maxDelayMs` instead of writing the whole context to a cold prompt cache.
- `task.namedModelFallback: false` holds a subagent whose model a selector names to the models that selector lists: no configured fallback chain, parent's model, prewalk target, context promotion or server-side fallback takes its place, also after a revive. A spawn none of whose models has working credentials fails.
- Extensions can contribute skill folders: the `skillPaths` a `resources_discover` handler returns are scanned after `skills.customDirectories` and join the session's skills, in its prompt, as `skill://<name>`, as `/skill:<name>` and in its subagents. The event is sent after `session_start` and again after `/reload`, a working-directory change and a change of the plugins, the extension sources or the skill settings. What its handlers and `session_start` handlers send waits until the session has those skills. SDK embedders get both events from the exported `initializeExtensions`.
- `OMP_AUTH_BROKER_TOKEN_FILE` accepts a private JSON file with the broker URL and bearer, without exporting the bearer. For bearers at least eight characters long, with the corresponding masking enabled, transcript masking, provider obfuscation and terminal-stream redaction protect the bare bearer across rotations, including previous values, at the next masking boundary after the value is read or observed.
- `retry.fallbackReturn: compaction` keeps a session that a rate limit or an overload moved to a fallback model on that fallback until a compaction its own model can read, a `/clear`, or a person's model choice, so the return sends the compacted context instead of the whole one; `retry.fallbackReturnMaxTokens` lets it return sooner while the own model's prompt cache still holds its last prompt and little was added. A held session's summary and handoff are written by the fallback, also before a resumed session's first run. The route and wait of a retry after a failure are decided as before. The default, `cooldown`, returns as before.
- `providers.anthropic.serverSideFallbackModels` makes the Anthropic server-side fallback chain configurable (e.g. `fable-5 -> opus-5 -> opus-4-8`) instead of the catalog's single-hop Opus 5 chain; the setting caps at the wire's three-entry limit and, when unset, follows the catalog chain ([#9376](https://github.com/can1357/oh-my-pi/pull/9376) by [@sjawhar](https://github.com/sjawhar)).
- `live.provider: openai` (or `OMP_LIVE_PROVIDER=openai`) runs live voice on OpenAI's own API with the `openai` provider's key and base URL from `models.yml`, a gateway included, so `/live` works without a ChatGPT sign-in and bills your API key. Every spoken request reaches the agent with what both speakers said before it, a call ends after 15 quiet minutes unless `live.idleStopMinutes` is set, and the key appears in no error or log line. `auto` never picks it.
- `/live on`, `/live off` and `/live status` work as typed input in RPC mode, as a `prompt` or through an extension's `pi.sendUserInput`: each runs at once, also during a turn, and answers in one line.

### Changed

- `tab.saveState()` writes default state files under the config root, so they follow `PI_CONFIG_DIR` and `OMP_CONFIG_ROOT` instead of always `~/.omp/browser-state`
- The browser relay's native-host launcher and a session forked into another terminal pane carry `OMP_CONFIG_ROOT` and `OMP_DOWNLOAD_ROOT`, so the host and the fork use the roots of the omp that started them
- Sessions in files take an OS lock on each session and on each write, with or without a daemon, so two processes on one machine no longer write one transcript where no daemon runs.
- `omp mv` refuses to move a directory while a session of it is open, and names the session to close.
- A Redis store finds a session by the id in its file name. A session in a file named for another id is not found, and a nested subagent transcript is not found by an id prefix.
- `gc.blobs` and `gc.archive` are off by default: a plain `omp gc --apply` sweeps no blobs and archives no sessions unless a setting or `--blobs` or `--archive` asks for it.
- One `get_subagent_messages` answer holds at most 8 MiB of the transcript (more only for a single record longer than 4 MiB). A client reads a long transcript by repeating the request from `nextByte` until it stops advancing.
- `--continue`, RPC `open_session`, the continuation search and the ACP session lists read only the sessions they need from a SQL session store: a directory's sessions newest first until the first that is not empty, the heads of later files together, the id table for a session id, and the modification-time groups needed for the sessions a list returns (which can include ties, skipped candidates, and unreadable newer files)
- A custom share script (`~/.omp/agent/share.ts`) gets the HTML file redacted and masked as an upload of `/share` is, subagent transcripts included. `/export` still writes the unmasked text.
- A session keeps the model you asked for apart from the fallback that serves it: `/model`, saved defaults, prewalk, resume and new subagents use the model you asked for, and your thinking level survives fallbacks and returns.
- After a fallback, a running task goes back to the model you asked for at the first turn after its cooldown ends, in the same prompt. `retry.fallbackRevertPolicy: never` still keeps the fallback.
- A model you pick while a task runs takes over at the task's next turn instead of its next request.
- A session returns to a model that refused its content 5 minutes after the refusal instead of staying on the fallback.
- A model whose classifier refuses a request is asked up to twice more, unchanged and within `retry.maxRetries`, before the turn or the advisor's review moves to a fallback or ends. The single lower-effort request after a repeated `reasoning_extraction` refusal is gone.
- After a refusal, a turn also skips the same model on another provider, under another spelling or on another route of it. Another product of the same version, such as GPT-5.6 Luna after GPT-5.6, is still asked.
- When every model a turn can use is already cooling, the turn waits for the first one within `retry.maxDelayMs` instead of failing. A task at work does the same at its next turn when another session cools its model meanwhile, and keeps its tool results.
- A model that failed in one session is skipped by the other sessions and subagents of the process until its cooldown ends, also after a resume. Refreshing the model list or picking the model no longer lifts the cooldown. A session with no other model is not held back by a cooldown whose end the provider did not state. A time the provider stated holds it, also after its own failure: the next prompt waits for that time within `retry.maxDelayMs`; past it, the prompt sends nothing and ends with the model and the time.
- While a model cools, titles, `/btw`, compactions, handoffs, branch summaries, judges, advisors and extensions send nothing to it either: such a request ends at once with an error that names the model and the end of its cooldown, or goes to the caller's next model. An advisor keeps an update it could not send for its next review.

### Fixed

- `omp auth import` keeps an Anthropic Console login beside the subscription login of the same account, and `omp auth-broker migrate` uploads it beside the broker's subscription login. Before, the import left the Console login out whenever it would have replaced the subscription login, and the migrate counted it as already held.
- A `before_agent_start` handler's `replaceSystemPromptPrefix` replaces the leading prompt of a GPT-6.2 session too, also one that resumes. Before, the session kept the prompt it first sent and told the change in a notice behind it, so the text of an ended instruction trial stayed for good.
- A `write` or `read` of `xd://<tool>`, the form of 18.x for plugin tools, names the bash command that replaced it. Before, the error proposed to write a file by that name.
- A background result that a stopped or failed run left to the transcript no longer keeps the session busy: its delivery ends when the result is stored, so later runs end.
- A memory recall that came late, after the backend failed at the first prompt, survives a compaction between two tool calls. Before, the prompt rendered after the compaction still took it as on its way, and the rest of the session had no memories.
- Plan, goal and vibe mode keep their instructions when a run's history is replaced (a compaction, a rewind, a fallback to a model that cannot read the last compaction): the run's next request carries them again, at its end. Before, the model went on without them until the next prompt, so in plan mode nothing told it any more to leave the working tree alone.
- A `task` result says that the subagent crossed its request budget (`<budget-notice>`), so a wrap-up of unfinished work no longer reads as an ordinary completion.
- A rate limit that cuts a reply after its first visible text keeps that text, waits or changes the model, and goes on from there, instead of ending the turn with an error
- `gh` and `glab` get the environment of the moment they run, so a variable that a session hook set, such as `OMP_SESSION_ID`, reaches them
- A subagent revived from its transcript has its session's Hindsight or Mnemopi memory again, so `recall`, `retain` and `reflect` work in it
- A turn whose model has no fallback waits out a gateway's 429 that states its wait and carries `x-should-retry: false`, instead of ending after one request
- `git worktree add` on a path where an earlier add was killed removes what that add left and goes on, instead of refusing the path.
- `task` says of a spawn that finds every subagent slot held that it is queued, in its reply and in its job's progress. Before, it was reported as spawned.
- The output limit sent for a model that was registered again counts the prompt with its new tokenizer.
- `/compact` goes on to the next method of the order it started with when its first method fails and `compaction.methodOrder` got shorter meanwhile. Before, it ended with a TypeError.
- A turn whose model has no fallback waits out a gateway's 429 that carries `x-should-retry: false`, for the time the 429 states or the usual window of a rate limit, instead of ending after one request.
- A model behind a gateway or proxy address again gets the whole snapcompact archive: 17 high-res pages fit the default frame budget, which now allows for pages drawn with the TrueType face. Tool results swapped for frames may take about half of a host's image byte budget, as before.
- A `models.yml` provider entry that declares models but no provider `baseUrl` is skipped whole, key and headers included. Before, only its models were skipped, and each start sent its key to the provider's own address (Google's, for `google`).
- Exa MCP calls send the Exa key in the `x-api-key` header. Before, it was in the URL (`?exaApiKey=`), where proxies and logs keep it. Websets MCP calls are unchanged.
- `omp --restore` reads the session's subagent transcripts one at a time instead of holding every one of them in memory at once: a measured restore of 80 transcripts of 20 MiB each (1.6 GiB in all) peaked at 230 MiB over its base, against 1,694 MiB before, and a restore no longer grows with the sum of the transcripts. It also leaves work a restart should not take up again: a subagent under one that was killed or stopped, or under one parked at a terminal `yield`; one its parent spawned before a `/clear` or on a branch it left; and a worker of a work pool its parent stopped, also when a call the worker had running wrote its result after the stop (one woken by new input after the stop still goes on).
- A built-in provider whose `baseUrl` is a gateway, proxy or mirror offers the models that endpoint lists, with the window, output limit, input types and effort levels it states, instead of the vendor's whole catalog. The same holds for a `models.yml` entry with a vendor `api` and a `baseUrl` but no `models` or `discovery`. A running session asks again every 30 minutes and takes changes without a restart. A failed refresh keeps the last list, another address, key or header set never sees it, and an unlisted catalog model still resolves by its exact selector. In v19.9.0 every catalog model was offered there, and a list that named other vendors' models put them under the wrong provider.
- An empty `baseUrl` in `models.yml`, as an unset variable leaves behind, counts as left out again, and so does one of blanks: a provider uses its vendor's address and a model its provider's. Before, an empty one made omp skip the whole file, and blanks became the address.
- `async.maxJobs` at `0` or less means no limit on running background jobs, and a value above 100 counts as written. v19.9.0 reads `0` as one job at a time and everything above 100 as 100.
- When `OPENAI_BASE_URL` or `ANTHROPIC_BASE_URL` is set, every request of the built-in `openai` or `anthropic` models goes to that address and none to the vendor, unless `models.yml` gives the provider another `baseUrl`; Foundry mode's `FOUNDRY_BASE_URL` and client certificate apply to Anthropic model discovery and web search too.
- `lazy: true` on an MCP server works again. The server no longer starts with the session: the session offers the tools it had when it last connected, also those release 18.18.6 stored, and the first call to one of them starts it and waits for it. A failed start fails that call, and the next call tries again. `/mcp list`, `/extensions` and `o2ctl mcp` say that such a server starts on first use. `/mcp reconnect <name>`, `/mcp test <name>` or `o2ctl mcp reconnect <name>` loads the tools of one that never connected. `enabled` and `lazy` also accept the strings `"true"`, `"false"`, `"1"` and `"0"` in a project's `.mcp.json` and in extension packages.
- A remote MCP server (`http` or `sse`) that was connected and then went away comes back by itself, also while the session idles: one quiet attempt after 15 seconds, with the pause doubled up to 5 minutes. The same holds for one that failed at startup because the `!command` of a header returned no value. v19.9.0 waited for `/mcp reconnect`, or for a tool call that then failed on the expired session.
- A run's end takes the run's own last turn when an assistant reply from outside the run (one that `Agent.emitExternalEvent` ends) ends after it, so a failed turn that streamed nothing is stored by the same rules as with no such reply. Before, the run's end took that reply for the run's last turn, and neither that failed turn nor the provider's error was stored.
- A rate limit (HTTP 429) on a model whose fallback could take the turn goes to that fallback after one request. Before, the provider repeated the request first, up to 10 times with up to a minute between two of them. Auto-compaction, advisors, titles and `omp auth-gateway stdio` do the same with their own next model. With no such model, the repeats stay.
- A run or a subagent that `/pause` holds no longer sends its next request to a model that started to cool meanwhile, nor does a provider's own repeat of a failed request: the session goes on with the model that can serve after the pause.
- An empty Anthropic prepaid balance (`Your credit balance is too low`) no longer ends the turn at once when there is no other account or fallback model: the request is repeated every 30 to 37.5 seconds, up to `retry.maxRetries` times, so a top-up or an automatic reload lets the turn go on.
- `session_stop` handlers run again when an automatic compaction fails to get the context under its limit, and when a run ends with no reply. Where the provider refused the summary, their answer can continue the run; where a compaction freed too little, or the run has no reply, it starts no turn.
- `before_agent_start` runs again for a turn that no prompt starts (`reason: "wake"`): an extension's message, a peer's message, a background result, an agent's queued message or a manual retry. An extension's addition to the system prompt is then there from the first turn of a resumed session.
- `read agent://<id>` of a subagent below the caller, or in the main agent's session tree, no longer waits on the session store when the subagent has published or its session is live: its `<id>.md` is read from the directory of its transcript, and without one its progress comes from its session. Every other `agent://` read and locate, a parked subagent's progress among them, ends when the call is aborted, or after one minute with an error that says to read again later; `read` locates and then resolves, so a store that answers slowly can hold one read up to two minutes. Before, one such read on a pod whose SQL session store had no free connection waited five hours, and its session took no queued message until it ended.
- On PostgreSQL session storage, a read (such as an `exists` of a path the store has not loaded, as an `agent://` lookup makes) no longer waits for every transcript write queued before it in the client's pool of two connections: it waits for the transactions that hold a connection and the reads queued before it, not for the whole write queue (minutes on a busy pod). The lease's claim, heartbeat and release, and the writes that create a session, take the same lane. A transcript write still gets a connection after at most four of these in a row, and the store opens no more connections than the pool holds; a client that does not report its pool size (`options.max`) keeps the pool's own order. When the server cannot be reached, a reservation that fails while none holds a connection fails the waiting ones at once, as the pool does.
- A turn that ends on its own while a speculative handoff is still generating runs the `session_stop` hooks again, and a hook that asks to continue gets its continuation turn in the same run, instead of an extension's reminder coming later and starting a turn while the handoff runs.
- A `write` or `edit` that is aborted after its change landed reports the change instead of an abort (`write` adds a note), and an aborted `write`, `edit` or `conflict://` write starts no further file write: a multi-file `edit`, magic-mode `edit` or `conflict://*` write names the files it changed and those it left.
- A `models.yml` edit that does not load (such as a half-saved file) no longer removes every custom provider, override and API key it defines from the running session at the next reload; the session keeps the last config that loaded and still shows the error until the file loads again ([#16401](https://github.com/can1357/oh-my-pi/pull/16401) by [@sjawhar](https://github.com/sjawhar)).
- A plugin's `omp.skills` (or `pi.skills`) folders in its `package.json` are read again, inside the plugin's own folder only, and a skill folder one level down (`skills/<group>/<skill>/SKILL.md`) is found again.
- `pi.sendMessage` returns a promise again that settles with the delivery and rejects when the send fails, so an extension can tell a message that did not arrive.
- A message that an extension sends as `aside`, or that waited for a session change, is no longer stored twice when its turn is stopped while another run still ends.
- A visible message of the user that an extension sends with a turn of its own, such as a skill prompt, goes to a run that starts while that turn is prepared, and gets a turn of its own when that run ends first; before, it was lost.
- A user's input stored while a run that accepts an empty reply ends stays in the session. Before, taking the empty reply off the stored branch also took off every later row except the ones kept out of context, so the input was gone after a reload. A message that lands in context after the empty reply, such as an advisor card, also stays in context; before, it left in the prompt's place and the empty reply stayed. A display-only row stored between the prompt and the reply stays on the branch; before, it left in the prompt's place. A row that a recovery copies back onto the branch no longer selects an entry that the recovery took off, which brought the empty reply back.
- Opening a session in PostgreSQL, MySQL or Redis no longer waits for the queued writes of every other session of the store, and no longer fails with another session's write error or keeps that error from the session it belongs to.
- Hindsight's `append` retention reads each older user message of a long session back once, not about four times at every turn. In a session of 2,000 user turns that had stopped omp for about a second after each turn.
- A provider's refusal that is also an account-policy denial goes on to the next model of `retry.fallbackChains` instead of ending the turn.
- The terminal no longer freezes while omp checks for leftover background processes when the agent finishes a turn, at session end, or before a project move. On a busy host, one check held the interface for more than 20 seconds.
- A model that reads its input append-only (GPT-6.2) keeps the system prompt and tools it was first sent until a compaction. A settings change, `/refresh`, a return to that model after a switch, a cold cache or a restart no longer rewrites that head; the change is told in a hidden notice and folds in at the next compaction. `context.applyToolChangesImmediately` does not fold that head either.
- When such a model takes an added tool as an `additional_tools` item, the session no longer records a new head for it: the recorded head stays the one the model was sent.
- After a restart, such a model is still offered each tool it took as an `additional_tools` item, in the item that first sent it, also while the restarted session lacks the tool or defines it anew. A tool the restarted session starts with that its kept head lacks goes out as an `additional_tools` item. Other models keep the head they resumed, as before, and are told the change by notice. Before, the first request after the restart left these tools out, missed the prompt cache, and the model could not use them until a compaction.
- With `secrets.maskSessionStore` on, the session store keeps the reasoning effort an OpenAI Responses request kept stable (`responsesEffortControls` on its response) as written: its efforts and anchors are no longer scanned for secret values. Before, a secret pattern that matched one of them changed it in the stored session, and after a resume a model that reads its input append-only could not use the record and missed the cached prefix.
- Print and RPC mode, and a subagent's cold revival, start a session saved on a model whose provider no longer exists, when no other saved model restores: the session resumes on the same model under the provider that the saved model's own `retry.fallbackChains` key names. Before, they refused to start. A role key, a provider wildcard or an entry for a different model does not move it. An interactive resume still moves to the default model with a notice.
- A side request (`/btw`, or an extension's `ctx.runEphemeralTurn`) that is still being prepared when its session closes is refused instead of going out with the secrets it should hide, and a session used again after its close still masks them.
- A message that an extension sent with `triggerTurn` stays in the conversation when the usage check refuses its turn or Escape ends it; before, it was lost.
- A turn whose `!command` `apiKey` in `models.yml` produced no key waits out the command's 30-second backoff and runs it again, up to three times, instead of ending with `No API key found` and the advice to use `/login`. The error names the provider whose command failed, and a host can send the prompt again. With a model in `retry.fallbackChains` that has a key, the turn goes on there at once, as before.
- A turn that found no key for GitHub Copilot no longer deletes the stored login; only an answer of GitHub that rejects the token does.
- `omp session unpack`, and resuming a session that moved to another machine, no longer create their session later after they failed on a full disk.
- A long output saved after a session was moved, forked or resumed without its files no longer takes the name of an older one, so a link to the older output is not found instead of showing the new one. New names are long numbers, such as `local://1798414502811456.log`; the links of existing sessions still open.
- With `OMP_SESSION_EXCLUSIVE=1`, a subagent that closes while the session store does not answer no longer ends the process. Its transcript is stored in a file beside its own once the store answers.
- A normal exit (`/exit`, the end of a `-p` run) with sessions in a SQL or Redis store waits again for the writes every session of the store still has queued, also those of a session that was not closed, before it gives its claims back. Before, an exit stored only the files of the session it closed, and another session's last entries were lost. The wait ends 7 s after the exit started, also while a session goes on writing: then one line on stderr and one line in the log name each file whose last entries may be lost, and the exit ends. On PostgreSQL and MySQL such a session keeps its claim until it expires (30 s), so no other process writes it while the write can still land.
- Turns that a compaction kept, or that were made while it ran, are no longer left out of the next request and the next summary when a stored line before the compaction is damaged.
- After a compaction, the session no longer keeps the messages before the cut in these places: the last run's end; the prompt-cache warmer's last request, until the next request; the date/cwd reminder's state for the cut turns, with the copy of the first turn it sent, also after the next request; the tokenizer's estimates; and, in a run still open after its loop ended (while a child or job can wake it), the history the run tells extensions when it ends.
- A date/cwd reminder placed after an interrupted-thinking note is sent right after the note again after a request on a model that is not sent the note (such as an Anthropic model), also when that request is the first after a compaction or after a resume. Before, switching to such a model and back sent the note without that reminder, or put the reminder after another turn.
- With `display.collapseCompacted` off, resuming a long session no longer blocks input for tens of seconds while the transcript replays, and a prompt or provider error that lands during that replay no longer triggers a second, synchronous replay of the whole history. The live transcript now draws at most `display.historyReplayMessages` (default 1000) stored messages from before the latest compaction's kept region, starting at a turn's first message, and reaches back further only to the turn of a `task` call whose background job still runs; set it to 0 to draw the whole history.
- `/pause` holds the model requests that still went out while the session was paused: those of subagents on worker threads, Mnemopi and Hindsight, local memory extraction, sharpshooter, routing hints, step summaries, job widgets, on-device titles, image questions and descriptions, edit auto-repair, described edits, eval completions, image, speech and video generation, transcription, hosted media jobs, spoken answers, dictation, commit messages, changelogs and `/annotate` summaries. Connection warm-ups are skipped. A held request's own time limit starts at the resume, and one whose turn, tool call or session ends is never sent.
- `/pause` holds the paid requests sent outside the agent loop until resume: session titles, `/btw` side turns, compaction summaries (remote compaction included), handoffs and judge questions. Before, they went out while the session was paused. A held request whose caller cancels is never sent.
- The subagent completion probe no longer writes the agent's whole prompt into the cache again: a probe is skipped, and the progress line keeps its last estimate, when the agent's prompt cache entry has expired or ends within 30 seconds, when its lifetime is unknown, or when less than 95% of the probe's prompt would be read from the cache. The entry is the one the agent's newest request left, including a request whose reply still streams once its usage reports cache use; a reply that reports cache reads but no writes counts its whole prompt as cached.
- With thinking level `auto`, a prompt on a model that takes its effort for the whole request (such as Claude Opus 4.8 and Sonnet 4.5) no longer changes the effort or thinking budget of the session's requests, which made the provider write the whole cached conversation again. `auto` keeps the level it chose for the first prompt and rates a prompt again only after a compaction (the prompt whose own compaction ran included), `/clear`, or a new choice of model or level; a prompt canceled before it is sent keeps none. An `ultrathink` prompt still raises the level for itself alone, and on any model a rating that fails after it falls back to the last rated level instead of the raised one.
- A memory recall that arrives after the conversation's cached prompt was sent without it now reaches the model as a hidden message after the turn's newest content. Before, the recall was dropped until the next prompt rebuild. A conversation that already carries the recall does not get it again.
- A session whose first Hindsight recall failed, timed out or fell into the pause after a failure recalls again at a later prompt. Before, it went on without its memories.
- A recall given back by a cancelled turn no longer stays in the system prompt when a fold during that turn's pre-prompt checks (a reload, compaction) rendered it there, also when that fold was still rendering at the cancel: the unsent head is rendered again without it.
- A prompt or a user-authored wake whose run fails as it starts, after its memory recall was prepared, gives the recall back too. A turn keeps its recall only once its messages reach the transcript.
- A Hindsight or Mnemopi recall that a cancelled turn gives back is withdrawn from the transcript, so a later turn or a resumed session never reuses a recall that no model was sent. A recall that a background `agent_start` recall adopted around the cancelled turn stays in use.
- A prompt cancelled after its Hindsight or Mnemopi recall was prepared, during the checks that run before its request is sent, no longer uses the recall up: the next turn is offered it again, with its memory notice. A memory backend gives a prepared recall back with the new optional `MemoryPromptPreparation.rollback()`.
- The HTML export (`/export`, `omp --export`) shows the images of subagent transcripts, which came out as broken pictures. Images that a transcript holds by reference are read in, and nothing is written back to the session store.
- `/share` and `omp share` replace held secrets in every field of a session that its viewer does not link by, the workspace path and a provider's reason for rewriting the input among them. The session store keeps those fields as they are.
- After OpenAI refuses a text with `cyber_policy`, judgments, `completion()` in eval, web search, session titles, commit messages and memory completions no longer send it to the next OpenAI model of their list: they go on to a model of another family, or end with the refusal.
- For a request that is not streamed, after OpenAI refuses it with `cyber_policy`, `omp auth-gateway stdio` goes on to a model of another family in the selector's list instead of answering at once, and no longer sends it to the selector's other OpenAI models. When no such model is left, or each fails with a server error, the answer is the refusal, not a server error that a client would send again.
- While `/new`, `/clear`, a session switch or a reload replaces the conversation, no turn starts. A prompt, a steer or a follow-up sent meanwhile is refused, and its text goes back into the editor; before, it could be answered from the old conversation and stored in neither session. A `!` or `$` command waits and runs in the session that follows. A finished job's result is saved in the session that is left. A message that asks for a turn gets it if its session goes on, and a peer's message is delivered afterwards.
- `/new` and a session switch that are refused or undone leave the queued messages in the queue, instead of sending them at once. A queue that holds a message of an agent runs on.
- After you approve a plan, the next request carries it also when a queued message starts that request, and when the prompt that was to start the work was refused. A plan you approve while a prompt is prepared or waits goes out with that prompt, instead of the plan approved before.
- A subagent whose assignment was handed back by a refused `/new` or a reload keeps messages of other agents until the assignment comes again, instead of answering them first.
- A prompt that was refused or stopped before its request no longer leaves the system prompt an extension made for it to the next turn that a message of an agent starts.
- Whoever sends input that is refused because the session is being replaced or reloaded learns it: ACP `session/prompt` and RPC `steer` and `follow_up` fail, `pi.sendUserInput` rejects, a live voice call says that the request was not carried out, and a plan approval, `/guided-goal`, `/ratchet` and a message to a subagent show it. Before, an ACP request waited forever and the others looked sent.
- `RpcClient.steer()` and `RpcClient.followUp()` reject when the agent answers with an error, instead of resolving.
- A prompt whose session may use only certain accounts, none of which can serve now, or whose login cannot be refreshed, is answered by the model's fallback chain. Without one, its text goes back into the editor with the reason; before, it was lost.
- A session started on a role (`--model @review`) falls back along that role's own `retry.fallbackChains` entry also when `modelRoles` names the model by an alias (`@default`) or a bare name (`gpt-4o`), when the role is unset and stands for another role's model, and when the model has no key. Before, the failing model was asked again until `retry.maxRetries` was spent, or the `default` chain answered.
- With `retry.usageAwareFallback`, a fallback whose accounts have all spent their usage no longer gets a request when no other model can serve. The requested model at its reserve, or held only by a policy block or a rejected login, serves again when its fallbacks cannot, instead of being taken for spent.
- After a refusal that carries an Anthropic fallback credit, another Claude model of the fallback chain answers when no model the credit is valid for can serve. Before, the turn ended on the refusal.
- `--model openai/<id>`, a subagent's `model` or a role that names an id the provider does not list no longer starts on a copy that another provider lists under the same name and that has no credentials. The start says so, and names the model that a role's fallback chain starts instead. Before, a fallback could answer for a model that never ran.
- After `/clear` or `/new`, the screen shows what the conversation that follows already holds, such as the result of a `!` command, and keeps the output of a command that still runs in it.
- `omp --continue` opens the newest stored session when it cannot be told whether another process holds it, instead of passing it over for an older one.
- After a `/clear`, a `smolscan` summary no longer brings the cleared conversation back, and an automatic shake no longer counts what it freed there.
- A thinking level picked between two fallback models is restored on resume.
- A plan approved in one session is no longer taken as approved in another one that has a file under the same `local://` name.
- A guest of a shared session sees and reads only that session and its agents, not other sessions of the same process.
- `omp --mode acp --no-session` no longer offers to list, load, fork or resume stored sessions.
- A reload that finds another session in its journal leaves that file and keeps its turns in a new one.
- Two processes no longer lose each other's confirmed writes to one session file through a linked directory, another home directory or an unusable lock directory.
- Resuming a SQL session whose last process was killed no longer logs `Session claim lost to another process` once per second while it waits for that process's claim to expire.
- On PostgreSQL, entries that a lock of the session's lease row kept out are sent again by themselves for 30 s, and the session reports that it could not save only after that. `flush()` and `close()` wait for those sends, and `appendEntriesAtomically()` waits for them before staging its batch. A refused batch is never sent again by itself. A close no longer reports a failure for entries it stored.
- A session on PostgreSQL or MySQL/MariaDB keeps its ID when its claim waits too long for a lock but the lease row still names this process, and saves its entries once the claim succeeds. Before, it moved to a new ID.
- On PostgreSQL, a rewrite refused at the session's lease lock no longer waits at the same lock again to remove its unpublished staged parts.
- Entries recorded while `/resume` loads another session stay in the outgoing session when the switch fails, including writes the store first refused. The switch refuses to leave entries that are not stored when the session moved to a sibling meanwhile, also while the target's claim was pending, or when another writer changed its file and the database does not answer the read that follows. It holds a sibling's claim until commit or rollback.
- A session restored to its original file after losing its lease saves new turns without an endless retry, keeping turns another writer added.
- On SQL session storage, a new session whose first save reached the database without its answer goes on saving under its ID, as long as its file still holds exactly what it sent. Before, each later save of that session was refused because its file was already there. A file that another writer replaced or added to is still refused.
- A session on SQL storage keeps its ID, and under `OMP_SESSION_EXCLUSIVE=1` its process keeps running, when another writer changed its stored transcript and the database does not answer the read that follows. The failure is reported, and the next write, `flush()` or `close()` reads the transcript again. If the close's read also gets no answer, it leaves the original untouched and saves in a sibling, or holds that sibling until storage returns; under `OMP_SESSION_EXCLUSIVE=1` it stops without a sibling. Before, the first failed read moved the session to a new ID or stopped the process.
- On SQL session storage, `history://`, messages to parked agents, the Agent Hub and restored subagent costs load metadata only for their session trees, rather than every stored session.
- A session that `/new` or `/resume` refused to leave, because the session store could not save an entry, goes on whole. Before, the next prompt went to a model without the conversation (`/new`), or was neither shown nor saved (`/resume`), and a refused `/new` had dropped the queued messages and stopped the background jobs. A second `/new` leaves such a session.
- An entry that a session records while `/new`, `/resume`, `/fork` or a branch saves it is no longer lost when the session database refuses that entry: the session stays open with the entry, and the command says why. The conversation and the queued messages stay too. Only background jobs can have been stopped by then, and the message says so. `/new` also waits for a slow database to store it. A session that keeps being written to while `/new` saves it is not left, and the message says so.
- `omp gc --blobs` counts a blob a transcript names as the session loader reads it, after the line's JSON is decoded, so a reference with an escaped character (`blob\u003asha256:…`) keeps its blob, as its raw spelling still does.
- `omp gc --blobs --apply` under SQL session storage no longer deletes a part of a parted blob (one larger than a row takes) that a stored transcript names when the table lacks the parted blob's reference to that part, nor a part of such a part, nor a part a transcript names on its own when the parted blob that lists it goes: gc keeps every part each named parted blob's row lists, at every depth, whatever references name it.
- With sessions in SQL or Redis, a compaction, a session switch and a close no longer wait for the writes of every other session in the same store, only for those of their own session. A close also waits for the queued writes of the session's subagents and of the sessions left before it (`/new`, a fork, a branch, a switch), so they are not lost.
- On SQL session storage, the stderr line of an `OMP_SESSION_EXCLUSIVE=1` stop no longer says that "another omp process holds its lease" when the heartbeat of the holder its lease row names has expired on the database clock. A refused claim's stop reads the row again, also after its wait heard a live holder, and names the holder with a note when its heartbeat has expired; when that read gives nothing, it names the holder its wait last heard, as last seen. When the claim's final attempt met database lock contention (the open write of a process that died, say), the stop says so, also when it could not name a holder and also for a session that RPC `open_session` or `switchSession` opens. A stop whose reason would claim a live holder says that this process does not hold the lease when that holder's heartbeat has expired.
- Subagents now start and report persistence failures when their first SQL transcript write fails, retaining pending entries for a later write. PostgreSQL transactions ended by the idle-in-transaction timeout (SQLSTATE 25P03) retry once on a new connection.
- Older assistant turns and tool start markers no longer keep their tool calls' arguments (commands, paths) in memory; a reader that needs them, such as the rebuild of a call left pending, reads them back from the store of older entries.
- After a compaction, deciding how to keep the older entries no longer leaves the replies and tool calls it summarized in the cache of recently read entries.
- `history://` lists SQL and Redis transcripts whose stored keys are relative or contain `..`, including after the working directory changes, without changing their stored spelling.
- `--resume <id>` and `--session-id <id>` with a whole session id open, among the sessions `omp gc --archive` moved out, the newest archive named for the id whose header holds it, so a newer archive under that name holding another session no longer opens in its place and a start never makes a new session under an id an archive holds.
- Resuming or switching to a large restored session, or its readable live file when archive checks fail, no longer parses the whole transcript into memory before moving older bodies to the cold store.
- PostgreSQL-backed sessions keep their ID when a write's lease check times out. The next persistence attempt checks ownership again before saving pending entries or edits. Automatic rewrite recovery applies while the PostgreSQL fence timeout remains the latest persistence failure. If another failure replaces it, edits to already stored entries remain pending until a later full rewrite succeeds. Later turns can save without those edits, and `flush()` or `close()` can succeed while they remain pending. A restart before that rewrite restores the earlier content. The retry runs only while the session stays open. `flush()`, `close()`, starting a new session and switching sessions do not start it, and they report nothing when every entry is already stored, so closing or leaving the session first drops the edit. Nothing retries on a timer: until the next append, flush, close or another session's write on the store, refused entries and the edit exist only in memory. Any later latched failure ends the retry; the edit, or a header or title change, then waits for the next full rewrite. Under `OMP_SESSION_EXCLUSIVE=1` a lease-check timeout no longer stops the process.
- Recovery and checkpoint-rewind copies retain usage and cache-refresh state without counting the same call twice in journal-wide totals, including repeated copies and forks without the original.
- Discard markers retain a failed assistant turn's final `errorMessage` without rewriting its original journal line.
- Patching a transcript line at or above the collaboration fetch cap rewrites the shortened line instead of leaving an unfetchable oversized line behind an appended patch record, including after resume.
- `/tan` report files served through `agent://` now mask secrets when the owner's `secrets.maskSessionStore` setting is enabled, while the live result keeps the original values.
- A live session's resend after a store refusal writes only the entries the store is missing, after the bytes it already holds, as the session's own next write would; it rewrites the whole transcript only where those bytes no longer match. It waits for a queued-conflict recovery in flight, which publishes the transcript itself.
- Long SQL transcripts stream through resume, rewrite, copies, debug reports, blob-reference scans and memory extraction. Rewrite acknowledgement checks compare raw stored bytes by streamed size and SHA-256; lost acknowledgements no longer require another whole-transcript string.
- On session stores with chunked reads, resending a transcript kept after a refused close compares raw stored bytes by streamed size and SHA-256 instead of loading one comparison string. It also parses the header from that stream when the close could not read the stored transcript.
- Queued indexed appends batch while a write is in flight, with admission waits before the next request or completed tool result. Exit records wait for storage confirmation within the shutdown deadline and do not consume another session's persistence failure.
- Chunked transcript reads retry a concurrent rewrite from the start without mixing bodies. Roster metadata retries reset their partial results, and a history read that exhausts its retries leaves no success stamp while other agents still hydrate.
- Full rewrites preserve concurrent appends, recovery stamps and titles. Invalid entry patches are skipped with a warning; a refused queued rewrite no longer permanently prevents later saves.
- RPC subagent-message pages and the Agent Hub read transcript windows, normally at most 8 MiB at a time, instead of whole database values. A line longer than 4 MiB can enlarge the window until it reaches EOF or a newline in its second half. They apply retry and elision stamps consistently with the session transcript.
- Cold-entry bodies and queued full rewrites use private owner-checked temporary files, or compressed memory when no safe spool is available, including on Windows and when a spool cannot be written. Deletion, failed copies, rollbacks and released failed-close transcripts promptly release those files.
- Under `session.storage: sql` on PostgreSQL with a nondeterministic (such as case-insensitive) collation on the `path` columns, deleting a session no longer deletes sessions, or fails in-progress saves, under another directory whose name differs only in letter case.
- Under `session.storage: sql` on SQLite, a parts table holding a rowid past 2^53 (as a copy or restore tool that keeps rowids can leave) no longer makes appends and rewrites fail (`datatype mismatch`, `UNIQUE constraint failed`) or chunked reads fail with a read conflict.
- Writing an entry nested more than 1,000 levels deep no longer rescans it at each of its first 1,000 levels. Recorded measurements for a 3,000-level entry with 100 fields per level fell from 605 ms to 10 ms per write; resuming a session with a 50,000-level older entry fell from 1.7 s to 36 ms.
- `--session-id <uuid>` refuses a saved session still held by another running omp process, before any model call and without changing its transcript or the terminal's last-session record. It waits as an explicit resume does, then resumes the same session once the holder releases it. SQL lookups also find the id in an explicit session directory, and new SQL sessions take a database-confirmed claim before publishing their header.
- Session switches no longer send the new conversation's next entry to the previous transcript when a write arrives during the final storage drain.
- Reloading a SQL-backed session keeps its own detached writer claim, instead of moving to a sibling or stopping an exclusive session. Writes during a transactional switch also keep the outgoing SQL journal.
- A SQL-backed session claims its loaded journal even when the header changes after the switch took its pre-load claim, so another manager cannot take that journal before its first append.
- A page of a renamed SQL or Redis session that ends past a character the title slot's end splits now keeps the stored byte positions, so the next page no longer skips bytes.
- SQL chunked reads keep titles paired with their transcript bytes, including on early close. On MySQL this holds for clients with `reserve()`, which read in a transaction-local snapshot without changing the connection's default isolation or holding a second pool connection for the completion check.
- A MySQL title update that changes no row no longer reports success when a peer replaced the session with different title metadata or modification time.
- Closing a SQL subagent session releases its path from its parent's lease records, and moving that closed path no longer puts it back under the parent's lease.
- Under `OMP_SESSION_EXCLUSIVE=1`, `flush()`, `flushSync()` and `close()` reject with `SessionExclusiveStopError` after the stop line when any entry remains unsaved. A switch interrupted by the stop keeps the stopped session's entries and claim, and RPC and print mode exit 1 without a crash dump; a stop that left every entry saved still flushes and closes cleanly.
- A SQL write refused by the lease fence during a sealed main session's close now reports the exclusive stop, or saves the entries and copies artifacts to a sibling without exclusive mode. A sealed subagent transcript keeps its existing close behavior.
- After an exclusive stop, `SessionManager.appendCustomEntriesToSession()` refuses custom entries for an earlier session without writing them.
- `omp render` removes only its temporary transcript copy, preserving the original session's prompt history and title under SQL storage.
- Under `session.storage: sql`, a resumed session reads its subagents' transcripts through `history://`, and the resume picker renames a session the table holds instead of failing. ([#13416](https://github.com/can1357/oh-my-pi/pull/13416) by [@sjawhar](https://github.com/sjawhar))
- Under `session.storage: sql`, `session://` lists, completes and reads SQL-only conversations, and Chat's past-conversation mentions include them. ([#13416](https://github.com/can1357/oh-my-pi/pull/13416) by [@sjawhar](https://github.com/sjawhar))
- Fixed SQL session storage holding Bun's default ten database connections per omp process; configured PostgreSQL and MySQL stores now use at most two and release them after 20 seconds of inactivity. ([#13416](https://github.com/can1357/oh-my-pi/pull/13416) by [@sjawhar](https://github.com/sjawhar))
- `omp --no-session` defers opening SQL storage until first use, retries a failed open on the next use, and still validates configuration at startup. `SqlSessionStorage.createOnFirstUse` supplies deferred opening.
- SQL session storage on MariaDB 11.6.2 or later retries error 1020 (`ER_CHECKREAD`) under `innodb_snapshot_isolation` like a deadlock victim, up to five attempts with a fresh transaction.
- A session database's first-connection refusal names the server's SQLSTATE beside the driver code without exposing the connection string; connection failures that reached no server retain the driver code alone.
- PostgreSQL transactions reset settings left by other clients of a transaction-mode pool. A connection no transaction can repair is closed and the operation retried at most 3 times. ([#13416](https://github.com/can1357/oh-my-pi/pull/13416) by [@sjawhar](https://github.com/sjawhar))
- An explicit exclusive resume on file storage waits up to 35 s for ownership before refusing without writing; non-exclusive behavior is unchanged.
- Fixed `omp --resume <path>` parsing an unchanged session file twice; large sessions now compare content digests for freshness and reparse only after a change.
- Fixed SQL- and Redis-backed session renames disappearing after shutdown interrupted their pending rewrite.
- A subagent launched while the session store refuses writes (a full or quota-exceeded disk, a SQL store that is down, busy or read-only, including PostgreSQL behind PgBouncer 1.22.0 to 1.26.1) now starts at once: its transcript stays in memory and is written once the store accepts writes, as the main session's is. Behind PgBouncer, a write that meets its login-retry error for a login the server rejected (a wrong password, for one) also reads as a store that is down; the writes waiting when the server rejects the login get the server's own error instead (28P01 for a wrong password), which is no refusal, so a close that meets it is not kept. A fork (`--fork`) and a switch to a new session path start the same way. `/tan` still fails while its parent session holds a write the store refused, because it writes and flushes the parent before it forks. Resuming a session that moved away and unpacking a session whose local copy diverged still fail, as their notice cannot be written, and drop the fork. A session whose close the store refused for an outage keeps its transcript until a later write lands on the same store, and then releases it; a close the store refused for permission is not kept, and the entries it could not write are lost. A session whose directory the store refuses to make now starts and warns instead of failing at start. A session the store refuses for permission (`EACCES`, `EPERM`, a read-only file system or SQLite database) also starts, but only its own writes try again
- `--session-id` now rejects missing or malformed UUIDs, foreign-session imports, and ACP mode before selecting a session.
- Whole-id lookups for `--resume`, `--session-id`, and `--fork` now read only files named for that id and files whose names record no id, and open only a matching header. Header-id collision checks still find sessions in unnamed files such as `current.jsonl`.
- `--resume <whole-id>` opens exactly that session without following continuations; `--session-id <id>` still opens a continuation when the file named for the id no longer holds its session.
- The search for the newest stored copy of a session (next entry) also works for files that begin with a title line, as every file omp writes does. It took none of them for a copy of the session, so the copy found first still opened. RPC `open_session` and `switch_session` open a newest copy that was recorded in another directory when it replaces one recorded in the present directory, and ACP `session/load`, `session/resume` and `session/fork` open it in the directory the request names, instead of refusing it. Its file stays where it is. In a session that runs in another directory than its file records, also after `--resume-in-cwd`, an extension's `ctx.reload()` works instead of failing with "Session reload cancelled", and a session lookup or a new session starts from the session directory of the directory it runs in, or from `--session-dir`.
- A lookup by session id or prefix (`--resume <id>`, `--session-id`, `--fork <id>`, `/resume`, RPC `open_session` and `switch_session`, ACP `session/load`, `session/resume` and `session/fork`, `omp render`, `omp anonymize`, `omp session` and `omp share`), a pick from the session pickers, and `--continue` now open the stored copy of the session whose last conversation entry is newest. A shared SQL or Redis session store can hold one copy of a session per machine or project directory, `gc --archive` keeps compressed copies, and a resume by path keeps writing `current.jsonl`; the lookup used to open the copy it found first, often an older one, and the turns only a newer copy held were missing from the resumed session. Copies that end at the same turn open the one found. When another copy wins, the launch says so: `Session <path>, another copy of the conversation in <path>, has its newest turn`. `--resume <path>` still opens the file it names. When the newer copy records a directory that does not exist on this machine and the copy the resume opened before opens here without a question, `--resume <id>` and `--session-id` open the newer copy in the launch directory, say so, and do not ask to move it; they still ask when that earlier copy would itself have asked (its directory is missing and it is not filed under the launch directory), and a newer copy filed under the launch directory moves into it without a question. A session stored only under another machine's sessions root is still not found by its id unless `--session-dir` names the directory that holds it. `--session-id <id>` refuses such an id as already in use on a SQL store with session claims too, where it used to start a new, empty session under the id.
- ACP `session/load`, `session/resume` and `session/fork` look a session up by the id table of a shared SQL store, where it has one, and also by its file name, instead of reading every session of the store. `session/fork` also finds a closed session of `--session-dir`, instead of failing with "ACP session not found", and forks a session recorded in another directory into the one the request names, instead of failing with "ACP session fork was cancelled".
- Opening or switching to a missing session no longer creates a blank session in its place when its archive restore fails or its moved transcript's archive is offline: it opens the moved session or fails with the cause and retry command. Sessions with no archive or recovery record still report `ENOENT` or start new without waiting for `omp gc`
- `omp gc --restore` rejects blank targets and incompatible phase flags, including `--strip`, before running maintenance
- Resuming an archived session loads turns added while it waited for storage maintenance
- Restoring archived artifacts preserves read-only directory permissions and newer live files, including after a killed restore is retried
- Restoring archived artifacts no longer replaces directories created concurrently by another opener or their newer files
- An archive restore never replaces a transcript that appears during restore: a different session is refused, while a same-id session stays readable with a recovery notice. Publication uses an exclusive hard link; a filesystem without hard links fails without deleting archive sources, even for transcript-only restores
- Archived artifact directories restore with non-replacing mkdir and file links, with recorded modes recovered after a killed restore
- Partially restored sessions open with a visible artifact-recovery notice and retry command while retaining their archive sources
- A killed archive-restore cleanup no longer leaves recovery records that block `omp gc` or that a later restore of the re-archived session would trust; each restore attempt's proof records are bound to that attempt
- Explicit archive requests refuse conflicting live sessions without preventing those live sessions from opening normally or clearing the archive's recovery state
- Readable live sessions remain usable when an unrelated archive directory is inaccessible, with one logged warning naming the original archive error
- Readable live sessions also remain usable when archive recovery cannot publish local protection and leaves no recovery record; explicit archive requests still fail without that protection
- `omp gc` protects unfinished restores' archived transcripts, artifacts and blob references from its other maintenance phases
- `omp gc --blobs` no longer treats an unavailable configured archive symlink as an empty archive when deciding which blobs to reclaim
- `omp gc --archive` reclaims temporary recovery files left by a killed archive restore
- SQL sessions recover writes raced by an older or non-claiming writer without erasing its entries, or fork with reason `replaced` or `contested`. A refused whole-transcript save (`rewriteEntries()` or a rewrite used by an append or rename) hands the conflict to queued recovery and waits for it instead of repeatedly stating the refused size. A rename settles once that recovery saved its title, and fails when the recovery does.
- A SQL subagent whose parent session is held by another process forks its transcript beside it instead of keeping new entries only in memory.
- Opening a SQL session emptied between its header read and load releases the unadopted claim.
- An exclusive stop writes nothing further, including during its wait to identify a lease holder or a concurrent close, so a SQLite full write cannot overwrite the holder's bytes.
- SQL storage releases claims missed by session teardown after other cleanup callbacks settle, including signals during extension startup and claims from subagents, deletes, renames and move destinations. Release has its own 2.25 s bound after cleanup, including beyond the ordinary 10 s deadline; it does not start while another callback never settles, and the lease then expires 30 s after its last heartbeat.
- Startup errors, missing files, cancelled pickers, RPC shutdown and exclusive stops release SQL claims before exiting instead of leaving them until lease expiry.
- Picking another session after automatic resume closes the superseded manager once the picked session owns its claim; picking the same session keeps its manager and claim.
- Exiting the startup composer with Ctrl+C or Ctrl+D on an empty draft, or quitting through the TUI debug socket while extensions load, releases SQL leases before exit. Ctrl+C first clears a nonempty draft.
- With sessions in SQL or Redis, `history://` no longer lists sessions of other projects when a stored session path contains `..`.
- SQL session deletes and replacing moves keep image blobs stored in the last five minutes for later garbage collection, preserving late uploads while another session's reference is still uncommitted.
- A blob-reference completion mark from an older build no longer makes `omp gc --blobs --apply` delete an image uploaded after that build's backfill. It reads every transcript until `--backfill-refs` has run again with this build.
- On PostgreSQL, a session whose claim lapsed confirms it again under the session's advisory lock before writing, even when a late heartbeat refreshed its row. A confirmation whose own deadline has passed cannot clear a later lapse. An older write admitted during the lapse cannot erase a turn reported as saved by that retry.
- ACP opens on an externally provisioned SQL store use the id index without a whole-store fallback, including on a miss, while preserving eligible own-directory copies and the existing fallback where no id table is available. Indexed copies with custom filenames remain eligible; `.bak` backups do not.
- Repository-scoped session pickers and single-session debug reports load only their indexed scopes. Pickers retain removed worktrees under relative sessions roots; reports include subagents under the session directory's own, normalized, absolute and working-directory-relative spellings, but omit other SDK-only spellings from transcripts and session-log selection even if already loaded.
- With `secrets.maskSessionStore` on, a value that only a project's own `secrets.yml` names stays masked in the stored session when the session leaves that project. Before, `/move`, `/wt` into a new worktree without the file, a branch made after the directory changed, and the late output of a command wrote the session again by the mask of the present project alone, and the value stood in the session store in plain text. A session moved by an earlier version can still hold such a value: change the secret.
- An edit of a stored message (`/shake`, `/dropimages`) that a full disk or a refusing session store kept from being saved is no longer lost without a word when you leave the session. `/new`, `/resume`, `/fork` and a branch save it first. If that fails, the session stays open and says why; the same command again leaves without the edit.
- A shell command that ends after you left its session and came back no longer undoes what the session changed meanwhile. Its output was saved with the whole transcript as it was when you left: an edited, pruned or image-stripped entry got its old text back, and, after a switch between projects, a value that the session's own `secrets.yml` masks could return to the stored transcript in plain text. Such a save now only ever appends the output, also when the session store was away as the command ended and the output is stored later.
- Under SQL session storage, a blob stored as parts (one larger than a row takes) now reads back whole when one of its parts is itself stored as parts. The writer lists a part's row where the table already holds one, and an earlier write with a smaller limit may have stored that row as parts; the reader gave that part's list of keys as its bytes, so the blob did not hash to its key and a resume without the local blob store left the image missing. The reader now follows parts up to 64 parted rows deep, reading each row once however many parts list it, and reads as missing a part that lists a blob it is part of, a parted row deeper than that, and a parted blob whose parts come to more bytes than its stated size.
- SQL session storage rejects invalid `maxBlobBytes` options and MySQL/MariaDB packet limits too small for a blob chunk instead of hanging during image persistence.
- Resuming a SQL session keeps Cursor server-record blobs local-only instead of copying them into the blob table.
- Missing snapcompact image frames are rendered again from their stored archive text and accepted only when their bytes hash to the original reference, keeping the prompt cache prefix unchanged; other frames retain the unavailable notice and log a warning.
- Under `session.storage: sql`, a launch that ends by an exit of its own after it took its session's lease (an unknown flag, no usable model, an `@file` that does not exist, a usage error found after startup, `--api-key` without a model, a cancelled startup picker) gives the lease back before it exits, and so do RPC mode's exits after it disposes its session and shutdown through the fallback command context of a session built without an extension runner; they left the row for 30 s before. An `OMP_SESSION_EXCLUSIVE=1` stop gives back the claims its store still holds before it exits.
- On Linux, the shared daemon keeps its `omp daemon` process name during startup, and CLI worker threads preserve their host's process title ([#24958](https://github.com/can1357/oh-my-pi/pull/24958) by [@sjawhar](https://github.com/sjawhar))
- The agent no longer skips a rate-limit retry when an earlier reply's `message_end` handlers finish after the retry begins ([#25021](https://github.com/can1357/oh-my-pi/pull/25021) by [@sjawhar](https://github.com/sjawhar))
- Without a session file, a subagent launch refused because another agent already holds its id no longer leaves its temporary directory behind, and an adopted subagent that an SDK host disposes itself now releases what it held (its temporary transcript and output, or a retained worktree).
- Without a session file, a kept-alive subagent whose adoption the lifecycle refuses (another agent took its id) no longer keeps its temporary directory for the life of the process.
- An isolated kept-alive subagent whose release starts before its run's end capture (its session disposed itself before or during that capture) now captures the run's patch first; the release removed the worktree that capture reads.
- Without a session file, evicting a kept-alive subagent's delivered result while a release of the subagent (or a park whose session a host then removed) still disposes its session no longer deletes the transcript that dispose writes; the temporary directory goes once that release has finished.
- A subagent whose session cleanup outlived its run and then failed (the link to its worker closed) no longer leaves its temporary directory or its isolated worktree behind.
- A system prompt change that the session holds for its prompt cache (a context file such as `AGENTS.md`, appended text, rules or a setting) now reaches the model in the first request after it, also after `/reload` and after a restart, whatever starts that turn: a person, an agent, or an extension's message. A change held while a run is in progress reaches the model at the run's next step. One hidden notice at the end of that request holds the whole new prompt; later requests replay it, so each change is told once. A tool change alone sends no notice, and neither does a resumed prompt that differs only in values the session store masks.
- `omp ps restart` and `omp ps mode <name> detached` no longer start a second process of a service whose stop left the first one running. Such a service now stays `stopping` until its process exits, also when a terminal run stops waiting for it or a daemon handover could not kill it, instead of being recorded as exited; the session that started it is still told when it exits. The restart reports `Service <name> did not stop`, as a replacing open already did, and a refused move to detached keeps the service's settings.
- When a service's process outlives the stop's wait, `omp ps stop`, `omp ps kill` and the `omp ps` board report `Still stopping <name>` instead of stopped, and the commands exit with status 1. A `proc://<service>/kill` write also says `Still stopping`, and `o2ctl services stop` exits with status 1.
- A task whose subagent session is closed while the task still runs now ends, instead of prompting the closed session again and waiting on it forever.
- Fixed a background job's live widget keeping the output of every job it ever read: a long `task` job's widget kept each finished child job's output (up to 256 Ki characters per job) after the job list dropped it, also for a subagent on a worker thread, and any line, key or capture a widget kept kept the whole text it was read with
- A shell command or eval cell whose job was cancelled, or an eval cell whose session stopped it, no longer moves to the background when its foreground wait ends: the call ends as aborted instead of reporting a background job.
- The first subagent started after a restart no longer waits for a scan of its session tree before its session exists. Its prompt lists live peers and counts the known parked peers in its tree. History lookups and restore still discover parked agents on demand. An `agent://` message or model control discovers the sender's parked agents first (once per session tree) unless it names `all`, a registered agent that scan cannot replace (a live one, the main session or an advisor), or a spawn that has not started yet. So it reaches the agent the startup scan would have found: a parked agent with that exact id (also one named `parent`) before a live agent whose id matches only ignoring case or the parent alias, the tree's own parked agent rather than one another session tree registered under that id, and, for a subagent without its own transcript, the parked agents of the main session's tree.
- An asynchronous call across a worker thread link no longer waits forever when the handler on the other side throws or returns a value that cannot be read (for example, an error whose `message` getter throws), or when its first reply cannot be sent: the caller gets an error. Only when no fallback reply can be sent either does the caller still wait until the link closes.
- `/retry` and `omp --restore` no longer run a tool batch again unless every result confirms that its tool never ran: a failed or "outcome unknown" result does not prove the call had no effect.
- A subagent whose run finishes while it is being released no longer keeps the resources its run held (such as an isolation workspace): their release now runs at once.
- A tool that an extension registers from a `tool_call` or `context` handler is no longer lost for the rest of the session when the call or turn is aborted while the tool is being activated. Only the handler's timeout can cancel the activation.
- A prompt, a custom prompt, or a send with `triggerTurn` or `deliverAs: "aside"` made while the session's dispose is under way is dropped with no turn, and a session used again after its dispose ended takes new work as before.
- Print mode no longer prints an earlier answer as the result of an input the session dropped: the run fails with the drop's error, unless a signal's teardown owns its exit.
- A message whose turn `/compact` (or RPC `compact`, or an extension's `ctx.compact()`), `/new` or a session switch cuts stays in the session, once; for `/new` and a switch, in the session you leave. Before, it could be lost while the prompt reported success. After a manual compaction, the message is answered when its request had not gone to the provider yet, also when the compaction fails or is cancelled, and a soft or native Anthropic compaction that succeeds keeps it verbatim. An explicit abort, or a caller that suppresses the continuation, still stops the turn; the next prompt carries the message.
- A steer or follow-up that the run had already taken for its next request stays in the session that `/new` or a session switch leaves. When the session is not left after all, it goes back to the queue; if the session had already stored it, a turn answers it, unless an abort came first. `/new` with `drop` discards it with the transcript.
- A session with no reply yet has no file. If the disk refuses to create it when `/new` or a switch leaves the session, a warning says so and you still leave; the message is then kept only in memory. A reload of such a session tries the write once more and then fails, keeping the message. A session that already has a file stays open when the store refuses its save, as above.
- A message that an extension sends with `pi.sendUserInput()` while a compaction, `/new` or a session switch cuts the turn is stored, also when it carries a tag.
- `AgentSession.waitForIdle()` also waits for a manual compaction that cut the turn, until the compaction resumes it.
- An IRC message that waits for a turn when the session reloads is no longer dropped when an extension's `session_switch` hook reloads the session again.
- After a reopen, `/resume` or a compaction, the model is sent a failed or stopped turn exactly as the live session sent it: text, tool calls, results and effort changes that later requests carried stay, and a turn that Retry, an automatic retry or a rule interrupt removed stays out. The provider's prompt cache keeps working across the reopen.
- Retry removes only the failure it retries. An earlier failed reply and the messages after it stay in the conversation, and Retry picks the same turn before and after a reopen, unless the provider refused the last request.
- A reply cut off mid-stream that omp continued stays in the model's history after a reopen, together with the hidden reminder that continued it.
- A tool call that an automatic retry kept stays in the conversation when the next attempt fails too.
- When a provider uses the id of a failed tool call again, the later call keeps its result after a reopen.
- A reply that fails in the moment omp prunes an outdated tool result is reported as the failure it is, not as the reply before it.
- `/context` shows a restored failed reply with its own time and origin.
- A prompt no longer hangs when the cost cap or the run's deadline stops omp right after a rule interrupted the reply.
- `retry.usageAwareFallback` checks the model a `before_agent_start` handler switched to instead of the one before it, for prompts and for custom messages that start a turn. A prompt the check refuses no longer loses the context queued for it.
- When the connection breaks while a model answers, omp asks the same model up to two more times before it goes to a fallback model, which would read the whole conversation again. The waits are random, so sessions that a restarted gateway cut together do not come back together.
- A request that OpenAI refuses with `cyber_policy` no longer goes out again through every other stored login, nor to the other OpenAI models of `retry.fallbackChains`, nor back to the model that refused it before the next prompt. A turn or an advisor's review goes on with the chain's next model of another family, or ends with the refusal. A compaction does the same. The refused model takes no cooldown. The request does not go out again with inline images or to keep the prompt cache warm either.
- A session whose turns a provider refused can be compacted again: the summary request no longer quotes the stored refusals.
- When OpenAI's compaction endpoint asks omp to wait (`Retry-After`), omp waits that long before it compacts again.
- When you pick a model of another provider while a request runs and that request then meets a usage limit, omp no longer spends a saved reset on the account you left and does not wait for it.
- When omp itself cuts off a retried reply, for example after a failed edit preview, that retry ends. The next prompt no longer starts with its attempts spent.
- An RPC prompt that you stop while omp waits to retry a failed request is reported as `aborted`, not as an error that a host may repeat.
- An RPC prompt that OpenAI refuses with `cyber_policy` ends with `error.code: "cyber_policy"` and `retryable: false` on its `prompt_result`, also when a gateway relays the refusal as a 5xx, so a host does not send the refused content again.
- An RPC `prompt`, `abort_and_prompt` or `resume` that fails because the agent is busy carries `code: "session_busy"` on its error response, and `error.code: "session_busy"` on the `prompt_result` of a prompt.
- An RPC prompt that is dropped before the session takes it (an `abort` while it waits for an input hook, its images or a run the agent started) reports `agentInvoked: false` on its `prompt_result`, so a host knows that no turn ran and can send it again.
- An RPC prompt reports the status and error of its own run. When the agent started another run first (an agent message, a background result or a continuation), the prompt no longer reports that run's outcome.
- An RPC host is answered while a slow `session_start` handler still runs. `negotiate_protocol`, `get_state` and every other command that starts no turn and changes neither the session, its history nor the goal no longer wait for the end of the startup, so a host with a time limit on its handshake does not give up. The other commands run once, after the startup. An `abort` sent meanwhile takes effect at once.
- A `pi.shutdown()` that an extension calls while an RPC process starts ends the process once the startup is over, also when no command follows.
- When an account reaches its usage limit and the only other account may not serve the model, omp no longer asks the spent account again up to ten times without a wait. It goes on to the fallback model after one retry.
- A rate limit without a stated wait no longer ends the turn when `retry.maxDelayMs` is shorter than the wait that omp guesses. The guess is cut to `retry.maxDelayMs`.
- A prompt no longer hangs when the cost cap stops an automatic retry before its request, or `--max-time` passes while omp waits to retry. The retry ends as failed, with the provider's error.
- A `discard` rule interrupt also removes the reply when omp prunes an outdated tool result at the same moment, and omp goes on with the rule's reminder.
- A message that an extension shows in an idle terminal session no longer draws the whole chat again once it is delivered, which for a message that starts a turn is at the end of that turn. With `display.collapseCompacted` off, a long session took no input for more than a second each time.
- Quitting while a turn is still being prepared (waiting for startup-deferred extensions, image normalization, an extension's `before_agent_start` handler, pre-prompt maintenance, a memory recall, or its dispatch behind a running turn) no longer waits up to 5 s for the model. Once the close has run the extensions' `session_shutdown` hooks and stops the running turn, the closed session sends no model request for that preparation's turn, nor its usage check or the automatic thinking-level, auto-prewalk or auto-parallel judges' requests; while those hooks still run, a request can still go out, as before. Some other requests of that preparation can still go out after that point: a context promotion's metadata lookup, a compaction that an extension's `before_agent_start` handler starts, and the Spotlight access check. The cut-off prompt goes back with its follow-ups, as on Esc, and one still on its way to the queue is not queued; a prompt without follow-ups still in image normalization when a fresh turn starts first is not handed back and returns `AgentBusyError`. A close whose teardown fails before it stops the running turn still ends each turn in preparation.
### Fixed

- In RPC mode, a long `bash` loop no longer ends omp with exit code `1` (`RPC output spool limit ... exceeded`) while the client reads slowly: a progress update of a tool call that a newer one replaces no longer stays in the output spool. The client still gets the call's last update, its result and every other frame. A host tool or custom tool must send its whole result so far in each update.
### Fixed

- A remote tool call that may already have run now reports an unknown outcome instead of sending the call again. This includes a call refused with 401 or 403 (refreshed credentials serve the next call), a call refused for want of scope (the consented scope serves the next call), and a call sent on a session that a redeployed server no longer knows (a new session serves the next call). Tool calls no longer follow redirects; they go straight to the same-origin endpoint another request was redirected to. A server whose endpoint redirects to another origin is refused at its opening request, `initialize` for a handshake-era server and `server/discover` for a server on the 2026-07-28 revision, and a tool call that meets such a redirect reports where it points; configure the final URL. A session hosts its MCP servers in-process while the omp daemon runs an older build whose host still follows such redirects.
### Fixed

- `omp auth import` keeps a login it can refresh when the export also holds a login of the same account that this omp cannot refresh, such as an Anthropic Console sign-in from a newer omp, and warns about each login it skipped.
### Fixed

- Cache warming no longer lets go of the prompt cache the next request reads after `/force`: a turn that forces a tool or turns tools off is neither tracked nor refreshed, so the cache of the turn before it stays warm and the next prompt reads it instead of writing it again.
### Added

- A release build can name itself: `OMP_BUILD_VERSION` (a leading `v` dropped) is compiled into the binary, and `omp --version` prints it, e.g. `omp/18.18.6-sami.20261215-204018`. Without it, `--version` prints the package version as before; the running environment cannot change a compiled binary's value.

### Changed

- omp edits files with `hashline` patches by default (`edit.mode`), and Anthropic cache keepalive (`providers.anthropic.cacheKeepalive`) and idle compaction (`compaction.idleEnabled`) stay off until you turn them on.
### Fixed

- Biome runs for a file only when a directory from the file's real path up to the filesystem root holds one of Biome's root markers (`biome.json`, `biome.jsonc`): a scratch file outside every Biome project starts no Biome process and gets no Biome diagnostics and no "diagnostics incomplete" note, also in a session inside a Biome project. A file under a Biome configuration still gets incomplete Biome diagnostics when its nearest configuration is `root: false` with no root configuration above it, or when no Biome executable resolves for its project. Each Biome lint, `biome format` and SwiftLint run ends after 25 s or after the caller's own budget (the `lsp` tool's `timeout`, each server's post-write diagnostics budget), whichever is longer, and on Linux once its process tree holds more than 4 GiB of resident memory. A Biome or SwiftLint lint that a bound ends now fails instead of reporting the file clean: the `lsp` tool reports the linter as failed, and post-write diagnostics report it as incomplete. Biome also logs one warning for each bound and spelling of the project's directory. On Linux the CLI runs under a child subreaper: a process it orphans still counts toward the memory cap, and a run ends only once every process it started has ended. On other POSIX systems the end of every run kills the run's process group. On POSIX the caller's abort, a bound and omp's exit each kill the run, so the native Biome binary no longer outlives npm's `biome` wrapper; a process that left the run's process group survives omp's exit, and nothing ends a run when omp itself is killed with SIGKILL. Windows has no process groups: there an abort, a bound or omp's exit requests termination of the run's process tree, omp's exit does not wait for it, and a process the CLI leaves behind after it exits may survive. A stopped Biome run counts as ended only once each process recorded before the stop is seen gone, and keeps its exit kill, memory cap, leftover kill and adapter until then. A workspace reload, session disposal and RPC stdin EOF each wait at most 4.5 s for their Biome requests; a request still pending then starts no native work when it resumes, and after a lint whose exit cannot be observed no further Biome scan starts in that process. A subagent's Biome lint runs on the main thread, and its adapter lease can end before that run's exit. Before, a lint whose caller gave up kept running under init; three times in 30 hours such runs grew to 39-103 GiB.
- A write whose format by a custom formatter such as Biome fails, or is ended by the write's 5 s budget or the caller's abort, leaves on disk the content the write returns instead of part of the formatter's output: the write ends the formatter's run, waits for it to end (at most 4.5 s), then writes its content back, and nothing of that format is written to the file after the write returns.
- Automatic and explicit Biome diagnostics run one native scan at a time per process: cancellation stops a scan's native descendants before the next scan, cache pressure or adapter replacement no longer cancels active requests, and each target is linted from its own nested or external project without bypassing operator binary-source restrictions ([#22572](https://github.com/can1357/oh-my-pi/pull/22572) by [@sjawhar](https://github.com/sjawhar)).
- Failed, cancelled, timed-out and unusable reports from any diagnostic server remain visible as incomplete beside successful findings, including late reports with no findings and in diagnostic cards; an unusable Biome report keeps the CLI's stderr cause ([#22572](https://github.com/can1357/oh-my-pi/pull/22572) by [@sjawhar](https://github.com/sjawhar)).
- RPC stdin EOF cancels a session's Biome scans but keeps diagnostic outcomes that settle before the session is disposed, and an in-flight write keeps its own outcome when its session owner is disposed ([#22572](https://github.com/can1357/oh-my-pi/pull/22572) by [@sjawhar](https://github.com/sjawhar)).
- A successful explicit `lsp` diagnostics call supersedes a file's older late diagnostics; later late diagnostics do not repeat the findings it showed, and still report an error it no longer showed when a write brings it back ([#22572](https://github.com/can1357/oh-my-pi/pull/22572) by [@sjawhar](https://github.com/sjawhar)).
- Retired advisor edit/write tool slates no longer keep session-change callbacks on the primary session, and advisor tool-name discovery registers none ([#22572](https://github.com/can1357/oh-my-pi/pull/22572) by [@sjawhar](https://github.com/sjawhar)).
### Fixed

- Cache warming now refreshes a prompt cache that lives 100 seconds or less when its refresh timer fires a few seconds late, and no longer sends and pays for a refresh that waited for a provider slot until too little of the cache's lifetime was left.
- SQL session storage judges a blob row's age by the database's clock: the database stamps the row as it is inserted, and `omp gc --blobs` and a session delete compare the stamp with the database's time less their five-minute grace. Before, the writer stamped the row with its own clock and the collector or the deleting process judged it by its own, so a writer more than five minutes behind, or a collector or deleter more than five minutes ahead, deleted a blob written seconds earlier.
### Added

- The `bash.reapBackground` setting is back. It defaults to `true`, which keeps the current behaviour. Set it to `false` on an interactive host that manages the processes its agents start: omp then skips the leftover-process scan and its reminder when the agent stops, and kills nothing that bash calls left running (`cmd &`, `nohup`) when the session ends or is replaced, tracked `&` jobs included. Only work that runs nothing but shell builtins, such as a loop around the builtin `sleep`, still ends with the session. The bash tool's notice for such a job then says that it keeps running.
### Fixed

- The `bash` tool takes its `cwd` argument again: the command runs in that directory instead of the session directory. A relative `cwd` resolves against the session directory and `/` names the workspace root; a missing directory or a file is an error, and nothing runs. An internal URL directory such as `skill://name` runs through the embedded shell. A leading `cd <path> && …` still selects the directory when `cwd` is omitted. Approval judges a call with `cwd` as `cd <cwd> && <command>`: no `bash.patterns` allow rule approves it outright, and the prompt shows the directory.
- A GPT-6.2 session, which keeps the `task` and `eval` descriptions it was sent until a compaction, is now told in a hidden note on the next turn when an agent is added, removed or given a new description (agents hub, plugin reload) or when the approved per-call models change; before, it was never told and kept the old lists until a compaction
- `bash.seccompTracking` (default `false`): set it to `true` to record what the programs bash launches write with v19.9.0's Linux seccomp file-change filter. The filter sets `no_new_privs`, so `sudo` and other set-user-ID programs that Python, `make` or `mise` start then run without their privileges. With the setting off, preload hooks report what Python, Node and Bun write, as on macOS, and writes by other programs (git, compilers, formatters, Go and other static binaries) are not recorded in the bash result's changes or the change journal, so commit drafts do not preselect them.
### Fixed

- Automatic Hindsight recall pauses after a failure for `hindsight.recallCooldownMs` (also `HINDSIGHT_RECALL_COOLDOWN_MS`, default 1 minute), doubling after further failures up to 30 minutes, or the configured first pause if longer. Subagents share the pause of the session state they started from. The pause stays in memory until this session state ends and also applies to compaction; a new process starts without it. A notice says when recall can try again; `0` disables the pause without changing an active session's cached prompt ([#19594](https://github.com/can1357/oh-my-pi/pull/19594) by [@sjawhar](https://github.com/sjawhar)).
- The `bash` tool takes `async: true` again: the call returns at once with a job ID, the command keeps its own `timeout` (300 s by default), and its result arrives as a follow-up that starts a turn, also after the final answer and in RPC and ACP sessions, where a `cmd &` job reports nothing then. No setting gates it. At the job limit the call is refused; a named service and a `pty` request get a notice.
### Fixed

- An interrupted reinstall of the same marketplace plugin version no longer leaves the installed plugin pointing to a missing cache directory.
- A marketplace plugin whose cache name is too long for the filesystem to keep a reinstall copy beside it is refused at install with an error that says so, instead of installing and then failing every same-version reinstall.
### Fixed

- After OpenAI refuses an image or speech prompt with `cyber_policy`, the request no longer sends it to another OpenAI or unknown-family model: `media.image.gen`, `media.image.edit` and `media.speech.speak` pass over those and go on to a model of another family, or end with the refusal.
### Fixed

- A session tool that browser code calls (`tool.<name>(…)`) no longer runs on after its tab is killed or its tab worker is replaced, as after a run timed out: the call is aborted.
- Composer predictions (`composer.predictions`) are off by default: each one is one more billed request over the whole conversation after every completed turn.
- Automatic compaction tries `remote`, `snapcompact`, `handoff`, `shake`, then `soft` by default (`compaction.methodOrder`): `snapcompact` costs no request and a handoff is a paid one, so the free method runs first.
- Subagents can start one more generation of subagents by default (`task.maxRecursionDepth` is `2`), so an agent that delegates keeps working.
- Eval-defined tools (`eval.tools.enabled`) are on by default, so tools that a cell defines for subagents keep working.
- `grep` shows 1 line of context before each match by default (`grep.contextBefore`), so an agent reads less after a search.
- `grep` shows 3 lines of context after each match by default (`grep.contextAfter`), so an agent reads less after a search.
- Print mode (`omp -p`, `--mode json`) ends after its last prompt by default (`async.printWake` is off), so scripts that call it end when they expect; `--wait-async` waits for background work for one run.
- A subagent thinks at its own configured level by default, also above its parent's (`task.capEffortAtParent` is off), so an effort chosen for a subagent on purpose applies.
### Fixed

- An open tab keeps the project's shared Chromium running after the connection omp used to open it drops, also when another tab opens and closes afterward. Before, that other tab's close gave back the last hold on Chromium, which then stopped under the open tab.

## [19.9.0] - 2026-12-29

### Breaking Changes

- Media generation now requires eval. Replace the `generate_image` and `tts` tools with `media.image.gen`, `media.image.edit`, and `media.speech.speak`, and update approval rules to use `media`.
- Replace `generate_image.enabled` and `speechgen.enabled` with `media.enabled`, which defaults to `true`.
- Removed the public exports `imageGenTool`, `imageGenSchema`, `getImageGenTools`, `getImageGenToolsWithRegistry`, and `ttsTool`.

### Added

- RPC `get_state` and collaboration guests now show saved model presets and the active preset ([#23161](https://github.com/can1357/oh-my-pi/pull/23161) by [@mttzzz](https://github.com/mttzzz)).
- RPC hosts can use `get_context_breakdown` to show token usage by `/context` category and read `compactionBoundaries` from `get_state` and subagent progress to show where automatic compaction is prepared and run ([#24731](https://github.com/can1357/oh-my-pi/pull/24731) by [@pasquale95](https://github.com/pasquale95), [#24733](https://github.com/can1357/oh-my-pi/pull/24733) by [@pasquale95](https://github.com/pasquale95)).
- Eval cells support image, speech, audio, video, and 3D mesh workflows, with examples at `help://eval/media` and file outputs you can pass directly to another action. Image and speech calls use configured model roles unless you specify a `model`; `media.speech.transcribe` accepts recordings and speech files. Speech output uses the returned audio format’s file extension and goes to a temporary directory if no path is specified. Mention `@media` to direct the agent to these capabilities or enable them for the current session without changing your config.
- Discover hosted media models and their options with `media.job.models` and `media.job.schema`. Use `media.job.run` to wait for results, or `media.job.submit` to start a job you can collect with `media.job.get` or stop with `media.job.cancel`. Hosted requests report any adjustments made to fit the model’s supported options. Tern previews audio, video, and 3D outputs inline, including results collected later.
- Opt in to sending a summary of omp’s CPU hotspots and stalls to your own service every 12 hours. Reporting requires `dev.perfSampling`, `dev.perfPush.endpoint`, and `dev.perfPush.token`, and excludes extension, project, and eval code.

### Changed

- OpenAI headline-only reasoning summaries appear as one flowing paragraph in the terminal, with the current headline highlighted while the model thinks.
- Shell activity rows are left-aligned, with timing, annotations, status, and the selection marker on the right. Effect indicators are dimmed while another step runs.
- Pastes over `paste.autoFileThreshold` (2,000 lines by default) now open a menu with “Attach as local file” selected instead of writing to a `local://` file without confirmation.
- Tern shows questions above the composer, like approval and secret prompts, with the answer count beside Cancel and Submit.
- Gemini 4 models on Stencil now support up to 128k output tokens, including thinking, up from 64k.
- The `perl` builtin runs loops, array access, subroutine calls, and method calls several times faster.

### Fixed

- Provider-discovered models stay available in `/model` and `^` mentions during sign-in token rotation or account switches, until a fresh model list is fetched.
- The `perl` builtin now preserves regex match variables after matching `if` and `unless` conditions and restores them after postfix `for` loops. It also fixes `Getopt::Long` array and hash options passed via scalar references and supports `Exporter` tag helpers used by modules such as `Text::Balanced`.
- The `perl` builtin uses system Perl for programs that call `fork` or load `threads` or `B`. If system Perl cannot be used, `fork` raises an error instead of returning `undef`.
- Invalid credential values are no longer written to logs when their type is incorrect.
- Running omp from Bash no longer causes session cleanup to stop shared speech, LSP, or MCP servers that other sessions may still be using.
- Tern no longer crashes when resuming a session that skips an automatic chart while redrawing an inline image, or when compacting a conversation after an aside follow-up and another aside ([#24901](https://github.com/can1357/oh-my-pi/issues/24901), [#24926](https://github.com/can1357/oh-my-pi/issues/24926)).
- Named Bash services on Unix can finish their `TERM` and `EXIT` handlers before the daemon’s shutdown deadline ([#24644](https://github.com/can1357/oh-my-pi/issues/24644), [#24944](https://github.com/can1357/oh-my-pi/pull/24944) by [@ArcueidMP](https://github.com/ArcueidMP)).
- Tern preserves the beginning of subagent transcripts in long sessions compacted after a read with a Spotlight notice.
- `/fast` and the `:fast` suffix now work for Gemini 4 Neon on Stencil with a Max pass.
- Generating an agent in `/agents` no longer interrupts subagent messaging or prevents parked subagents from resuming. Completing a security scan now ends only the scan’s own agents, leaving the session’s parked subagents available ([#24908](https://github.com/can1357/oh-my-pi/pull/24908) by [@Xytronix](https://github.com/Xytronix)).
- Automatic compaction shortens long tool output before removing images when Spotlight or `shake` cannot free enough context. When resuming with an expired prompt cache, idle Shake and Spotlight run and appear on the context meter only if they free at least 20% of the context ([#24869](https://github.com/can1357/oh-my-pi/pull/24869) by [@Xytronix](https://github.com/Xytronix)).
- `/git` no longer fails or hangs on very large files or diffs and explains when a file cannot be shown. Diffs with more than 5,120 added and removed lines combined may mark more lines as changed when blocks are moved or repeated ([#24843](https://github.com/can1357/oh-my-pi/pull/24843) by [@Xytronix](https://github.com/Xytronix), [#24896](https://github.com/can1357/oh-my-pi/pull/24896) by [@Xytronix](https://github.com/Xytronix)).
- Diffs no longer mistake an embedded `diff --git` string after a carriage return or Unicode line separator for a new file in reviews, PR diffs, `omp git`, or merged changes from isolated agents ([#24842](https://github.com/can1357/oh-my-pi/pull/24842) by [@Xytronix](https://github.com/Xytronix)).

## [19.8.16] - 2026-12-29

### Added

- Connect StepFun China and Step Plan accounts through `/login` or their respective API-key environment variables. The `stepfun` provider now supports Step 5, DeepSeek V4.1 Flash, and video input ([#24500](https://github.com/can1357/oh-my-pi/pull/24500) by [@RND332](https://github.com/RND332)).
- Extensions can check the session’s approval mode at any time with `ctx.getApprovalMode()` and veto final tool inputs with `tool_call_final` after rewrites and host approval. Approval handlers can inspect the input and what triggered the prompt through `tool_approval_requested`, and pass a reason to `ctx.resolveToolApproval(id, answer, { reason })`. Denial reasons are shown to the model ([#23878](https://github.com/can1357/oh-my-pi/pull/23878) by [@geibos](https://github.com/geibos), [#23883](https://github.com/can1357/oh-my-pi/pull/23883) by [@geibos](https://github.com/geibos)).
- Terminals that support OSC 7501 program status, such as Rex, now show the agent’s current activity, what a paused run is waiting for, and each running background job or agent separately. Once support is confirmed, the window title no longer duplicates the run status ([#23712](https://github.com/can1357/oh-my-pi/pull/23712) by [@ryanskidmore](https://github.com/ryanskidmore)).
- In Spotlight experiment sessions, `web_search` surfaces the most relevant passages from long snippets without lengthening results ([#23424](https://github.com/can1357/oh-my-pi/pull/23424) by [@will-bogusz](https://github.com/will-bogusz)).
- `omp usage`, `/usage`, and the status line show purchased Codex credits separately from saved resets and indicate when credits are paying for requests or a cap prevents their use ([#23397](https://github.com/can1357/oh-my-pi/pull/23397) by [@will-bogusz](https://github.com/will-bogusz)).
- After SnapCompact, `grep` and `read` can recover earlier tool inputs and outputs from `history://current/archive` on the current branch since the last `/clear`. Enable `compaction.snapcompactReminder` to remind the model after each SnapCompact ([#23419](https://github.com/can1357/oh-my-pi/pull/23419) by [@will-bogusz](https://github.com/will-bogusz)).

### Changed

- Clipboard paste can read Finder selections directly on macOS and no longer requires clipboard utilities on X11 or on Wayland with data-control support.
- Reading or mentioning audio files is more efficient, and recordings rejected for length or size are no longer saved in the session ([#24630](https://github.com/can1357/oh-my-pi/pull/24630) by [@eggpeat](https://github.com/eggpeat)).
- The `/rewind` filter keeps the selection near your starting point as you type. `/copy` and `/annotate session` now use the same navigation as `/rewind`: `←` and `→` jump between user turns, `f` filters by words, and `Tab` browses blocks within a turn. `/copy` also hides context messages, so pressing `Enter` after resuming copies the last reply.
- On Linux and macOS, each project or `app` browser profile limits cached pages and compiled scripts to about 100 MB each without clearing logins or site data. Windows retains Chromium’s default limits ([#24581](https://github.com/can1357/oh-my-pi/pull/24581) by [@will-bogusz](https://github.com/will-bogusz)).

### Fixed

- Switching back to a recently used model compacts context before your next message when enough has accumulated. Resuming a long session shortly after a recap or composer prediction no longer compacts a prompt the provider still has cached ([#24502](https://github.com/can1357/oh-my-pi/pull/24502) by [@will-bogusz](https://github.com/will-bogusz)).
- Tern updates background job cards in place instead of posting a new card for every progress update.
- `/review pr://<N>` reviews the pull request in the checkout’s repository, and `/review` accepts `pr://` references on GitHub Enterprise hosts ([#24054](https://github.com/can1357/oh-my-pi/pull/24054) by [@pwagland](https://github.com/pwagland)).
- Spotlight keeps tool-call secrets out of the search-ranking model even when secret masking is disabled, and preserves section headers when shortening non-test `bash` output ([#23878](https://github.com/can1357/oh-my-pi/pull/23878), [#24432](https://github.com/can1357/oh-my-pi/pull/24432) by [@will-bogusz](https://github.com/will-bogusz)).
- An extension that suspends itself during `tool_call` no longer causes the next extension’s veto to be skipped. Extension asides can also start a turn in an idle session again after you interrupt the agent with `Enter` to send a queued message ([#23878](https://github.com/can1357/oh-my-pi/pull/23878), [#24597](https://github.com/can1357/oh-my-pi/issues/24597)).
- Automatic compaction no longer repeats requests at every step when it can’t reach the configured limit. It reports the failure and tries again at the end of the turn while `shake` continues trimming. It also moves on when `smolscan` would free too little context and retries temporary Spotlight or `@smol` failures once.
- Fixed intermittent timeouts when reading multiple PDF pages with Chromium as the fallback renderer.
- Chromium downloads and `mailto:` links no longer delay the next browser call while the current page is loading. Click and `tab.check()` timeouts for hidden checkboxes and radio buttons now suggest a label selector when one uniquely identifies the label ([#24662](https://github.com/can1357/oh-my-pi/pull/24662) by [@will-bogusz](https://github.com/will-bogusz), [#21724](https://github.com/can1357/oh-my-pi/pull/21724) by [@will-bogusz](https://github.com/will-bogusz)).
- On macOS and Windows, omp preserves `PYTHONPATH`, `NODE_OPTIONS`, and `BUN_OPTIONS` set before startup or exported in a `bash` call. With the shell minimizer enabled, changes to omp-provided variables such as `CI` and `PAGER` now apply to the rest of the command ([#24844](https://github.com/can1357/oh-my-pi/pull/24844) by [@alphastorm](https://github.com/alphastorm), [#24846](https://github.com/can1357/oh-my-pi/pull/24846) by [@alphastorm](https://github.com/alphastorm)).
- The Codex cache indicator, its tooltip, and `/session` show actual cache usage for the last reply instead of predicting the next request’s cache hit ([#23211](https://github.com/can1357/oh-my-pi/pull/23211) by [@will-bogusz](https://github.com/will-bogusz)).
- Text-only retry models are no longer skipped when they can fit the text of a compacted session archive but not its images ([#24363](https://github.com/can1357/oh-my-pi/pull/24363) by [@will-bogusz](https://github.com/will-bogusz)).
- Session ownership is reported as unknown rather than available when the daemon stalls while registering an offline claim ([#24659](https://github.com/can1357/oh-my-pi/pull/24659) by [@eggpeat](https://github.com/eggpeat)).
- Rejected edits that overlap an earlier operation in the same call now show a single explanation ([#24534](https://github.com/can1357/oh-my-pi/pull/24534) by [@eggpeat](https://github.com/eggpeat)).
- `read` returns the requested bioRxiv or medRxiv preprint revision with version-specific article and PDF links. If the revision doesn’t exist, it returns the latest version and explains why ([#24528](https://github.com/can1357/oh-my-pi/pull/24528) by [@gudkovWay](https://github.com/gudkovWay)).
- In eval, Python tasks that outlive their cells can still write files with `write()`. If they attempt a tool call, the error now explains why it failed ([#24845](https://github.com/can1357/oh-my-pi/pull/24845) by [@alphastorm](https://github.com/alphastorm)).
- Starting `/live` mid-chat no longer fails when truncating an earlier message would split an emoji or icon ([#24515](https://github.com/can1357/oh-my-pi/pull/24515) by [@camjac251](https://github.com/camjac251)).
- `tab.waitForText` matches case-insensitively on non-native Tern tabs unless `exact` is set ([#24482](https://github.com/can1357/oh-my-pi/pull/24482) by [@eggpeat](https://github.com/eggpeat)).
- `help://read` and its topics work in `omp read` and through `read`, `grep`, and `bash` when a `read` override delegates without providing its own documentation ([#24436](https://github.com/can1357/oh-my-pi/pull/24436) by [@DragonFSKY](https://github.com/DragonFSKY)).
- Hindsight warns when a loaded mental model failed its last refresh, explains how to refresh it, and flags it in `/memory mm list` ([#24407](https://github.com/can1357/oh-my-pi/pull/24407) by [@rgeraskin](https://github.com/rgeraskin)).
- Fixed a Linux startup hang when an `ldd` wrapper took over terminal input during the update check ([#24605](https://github.com/can1357/oh-my-pi/issues/24605)).
- Manual subagent effort changes can exceed `task.capEffortAtParent` and `task.maxEffort` and persist when a subagent is revived. Automatic and agent-initiated changes still respect those caps using the child model’s effort aliases. Model selectors, `/effort`, and model mentions now apply and display the actual tier each alias represents.

## [19.8.15] - 2026-12-27

### Added

- Use `--untrusted-project` to ignore project-provided configuration, prompts, and code and disable LSP. Start omp outside the untrusted project and point `--cwd` at it.
- When `web_search` shortens a source excerpt, it now provides a `local://` path to read the full excerpt returned by the search provider without fetching the page ([#23426](https://github.com/can1357/oh-my-pi/pull/23426) by [@will-bogusz](https://github.com/will-bogusz)).
- omp reminds you once a day during the final three days before your Claude login expires and points you to `/login` to renew it.
- Send video directly to compatible models through `read`, paste, or `@` mentions, and send audio to Gemini through `read`. The `read` tool accepts local files and URLs, including clips selected with `path:start-end`. Pasted or mentioned MKV, AVI, WMV, and M4V videos are converted to MP4. Requests omit the oldest media if needed to fit provider limits, and omp shows how to install `ffprobe` when it is missing ([#22568](https://github.com/can1357/oh-my-pi/pull/22568) by [@qt715](https://github.com/qt715), [#22571](https://github.com/can1357/oh-my-pi/pull/22571) by [@qt715](https://github.com/qt715), [#22570](https://github.com/can1357/oh-my-pi/pull/22570) by [@qt715](https://github.com/qt715)).
- Use `read recording:transcript` to get a timestamped transcript of an audio or video file, or add a time range to transcribe just a clip. Transcription uses an audio-capable active model or one configured for the vision or default role ([#16611](https://github.com/can1357/oh-my-pi/pull/16611) by [@will-bogusz](https://github.com/will-bogusz)).

### Changed

- Custom models can declare `video` input in `models.yml`, and an explicit `input` list now takes precedence over the catalog’s supported input types ([#22540](https://github.com/can1357/oh-my-pi/pull/22540) by [@qt715](https://github.com/qt715)).
- `tab.screenshot()` captures JPEG and WebP in a single pass when change detection is off ([#24648](https://github.com/can1357/oh-my-pi/pull/24648) by [@wolfiesch](https://github.com/wolfiesch)).
- `/btw` and mid-turn asides can search files, code, and the web and use read-only LSP queries; lookups that aren’t read-only, such as `ssh://` paths, are refused. In Tern, asides can also list and read blocks and open new blocks, tabs, sessions, or files on request. Disable `btw.ternActions` to prevent those opening actions.
- Mid-turn asides stay in their own cards where you sent them, and starting a new aside collapses the previous one in place.
- `/reload` and `/reload keep` refresh extensions, extension shortcuts, and standalone custom tools without restarting the session. Load failures are reported and the last working version stays active. Reloading during a reply waits for the agent to yield; extensions receive `session_shutdown` with `reason: "reload"` before replacement ([#15774](https://github.com/can1357/oh-my-pi/pull/15774) by [@mvid](https://github.com/mvid)).
- `/extended-context` now affects only the current session. Set the saved default under Extended Context in `/settings`. Changing or resetting a setting in `/settings` now takes effect even if a command or launch flag previously overrode it for the session.
- Compatible Claude models pick up tool changes from reloads, settings, and MCP servers immediately without invalidating the prompt cache, including with `/reload keep`. GPT-5.4 and later support the same behavior for newly added tools on the OpenAI API, Stencil Cloud, and OpenCode Go.
- Claude requests can now include up to 90 images on NanoGPT and 20 on Snowflake, up from five on each, subject to provider request-size limits ([#24243](https://github.com/can1357/oh-my-pi/pull/24243) by [@Xytronix](https://github.com/Xytronix)).
- Usage-aware fallback automatically returns to the original model when its usage recovers. While the fallback is active, the `/switch` picker and bare `/switch` or `/model` show which model it will return to ([#23395](https://github.com/can1357/oh-my-pi/pull/23395) by [@will-bogusz](https://github.com/will-bogusz)).
- When an update changes the default for a setting you’ve customized, omp asks once whether to keep your value or try the new default, and explains the difference. This first applies to `steeringTarget`, whose default changes from `steer` to `aside`.

### Fixed

- The editor stays responsive while large sessions are saved after compaction, without losing history ([#24664](https://github.com/can1357/oh-my-pi/issues/24664)).
- Chromium screenshots capture the selected element even if scrolling changes whether it matches the selector. A page that cannot render no longer breaks later screenshots; errors explain the cause, and fallback captures warn when they may be stale or show only the viewport ([#24648](https://github.com/can1357/oh-my-pi/pull/24648) by [@wolfiesch](https://github.com/wolfiesch), [#24492](https://github.com/can1357/oh-my-pi/pull/24492) by [@will-bogusz](https://github.com/will-bogusz)).
- Switching sessions or working directories discards pending tool approvals instead of carrying them into the new context ([#23884](https://github.com/can1357/oh-my-pi/pull/23884) by [@geibos](https://github.com/geibos)).
- Long-running `bash` loops no longer make typing progressively slower. Their cards show the latest 10 tool calls and count earlier ones.
- `/btw` and aside follow-ups retain their conversation history after a failed or stopped reply or a restart. Messages forwarded by an aside also preserve `ultrathink` and `chillax` ([#24073](https://github.com/can1357/oh-my-pi/issues/24073)).
- omp no longer starts duplicate background daemons when a startup hangs, and identifies the hung process. Open sessions reconnect after daemon restarts or upgrades and continue saving after a slow daemon response ([#24061](https://github.com/can1357/oh-my-pi/issues/24061), [#24173](https://github.com/can1357/oh-my-pi/pull/24173) by [@wolfiesch](https://github.com/wolfiesch)).
- `/compact spotlight` retries access after a refusal instead of continuing to fail after permission is granted ([#24537](https://github.com/can1357/oh-my-pi/issues/24537)).
- Reloading a symlinked extension picks up its new target. `/reload tree` and `/reload` from a subagent view refresh running subagents with the parent’s current rules, skills, and context files.
- Suggested retries for unmatched multiline edits correct each line without duplicating code. Cursor’s StrReplace no longer writes Spotlight continuation markers into files, and `apply_patch` preserves unchanged context exactly as written ([#24199](https://github.com/can1357/oh-my-pi/pull/24199) by [@eggpeat](https://github.com/eggpeat), [#24232](https://github.com/can1357/oh-my-pi/pull/24232) by [@eggpeat](https://github.com/eggpeat), [#24585](https://github.com/can1357/oh-my-pi/pull/24585) by [@alphastorm](https://github.com/alphastorm)).
- Image publishing backends configured through `images.urls.backends` no longer overwrite earlier images with the same filename ([#24326](https://github.com/can1357/oh-my-pi/issues/24326)).
- Tern’s `/btw` history supports keyboard scrolling, opens or sends follow-ups at the end, and starts at the top when you select a different question. `/btw` and aside answers render images, embedded pages, and SVGs instead of showing their markup ([#24211](https://github.com/can1357/oh-my-pi/issues/24211)).
- Eval’s `sh()` warns when shell output stops early, and eval’s `read()` makes truncated web responses and continuation instructions clear without appending them to requested line ranges ([#24397](https://github.com/can1357/oh-my-pi/pull/24397) by [@will-bogusz](https://github.com/will-bogusz), [#24385](https://github.com/can1357/oh-my-pi/pull/24385) by [@will-bogusz](https://github.com/will-bogusz)).
- `task` reports failure when the background-job limit prevents every agent from starting, and `bash` services report failure when they exit with an error before becoming ready ([#24383](https://github.com/can1357/oh-my-pi/pull/24383) by [@will-bogusz](https://github.com/will-bogusz), [#24384](https://github.com/can1357/oh-my-pi/pull/24384) by [@will-bogusz](https://github.com/will-bogusz)).
- Spotlight preserves TypeScript errors and Bun test totals when shortening long logs ([#24425](https://github.com/can1357/oh-my-pi/pull/24425) by [@will-bogusz](https://github.com/will-bogusz)).
- `wait` no longer claims that a subagent or `judge_batch` job with visible progress has produced no output. It includes images from completed jobs, including eval cells that moved to the background ([#24430](https://github.com/can1357/oh-my-pi/pull/24430) by [@will-bogusz](https://github.com/will-bogusz), [#24586](https://github.com/can1357/oh-my-pi/pull/24586) by [@alphastorm](https://github.com/alphastorm)).
- `edit` rejects changes to lines the agent never saw because a `read`, `grep`, or `ast_grep` result was shortened ([#24401](https://github.com/can1357/oh-my-pi/pull/24401) by [@will-bogusz](https://github.com/will-bogusz)).
- Image omission notices stay stable across requests. Images omitted to meet provider limits stay omitted after a resume, fork, session switch, or rewind, and `/btw`, advisors, and auto-learn no longer change which images the main conversation sends. Oversized tool-result images no longer cause the accompanying text to be dropped ([#23687](https://github.com/can1357/oh-my-pi/pull/23687) by [@koeria](https://github.com/koeria), [#24267](https://github.com/can1357/oh-my-pi/pull/24267) by [@Xytronix](https://github.com/Xytronix), [#24243](https://github.com/can1357/oh-my-pi/pull/24243) by [@Xytronix](https://github.com/Xytronix)).
- When saved credentials can’t be decrypted, such as when the macOS keychain is locked, omp explains the credential problem and how to unlock the keychain instead of reporting a missing API key ([#24328](https://github.com/can1357/oh-my-pi/issues/24328)).
- Reading a web page returns its content rather than substituting a linked PDF. Web matches from `grep` and `ast_grep` show the original URL and no longer disappear when different jq filters query the same JSON URL ([#24587](https://github.com/can1357/oh-my-pi/pull/24587) by [@alphastorm](https://github.com/alphastorm), [#24404](https://github.com/can1357/oh-my-pi/pull/24404) by [@will-bogusz](https://github.com/will-bogusz)).
- Rust definitions and references work in checkouts that pin their own toolchain even if the session started elsewhere. Empty lookups explain when rust-analyzer hasn’t loaded a crate containing the file. LSP failures are reported as errors, and shell invocations exit with status 1 and write the error to stderr ([#24588](https://github.com/can1357/oh-my-pi/pull/24588) by [@alphastorm](https://github.com/alphastorm), [#24589](https://github.com/can1357/oh-my-pi/pull/24589) by [@alphastorm](https://github.com/alphastorm), [#24393](https://github.com/can1357/oh-my-pi/pull/24393) by [@will-bogusz](https://github.com/will-bogusz)).
- GitHub resource reads, including `issue://` and `pr://`, retry once when the connection drops ([#24590](https://github.com/can1357/oh-my-pi/pull/24590) by [@alphastorm](https://github.com/alphastorm)).
- Overlapping `bash` calls no longer misreport live background jobs as killed. `wait` and `kill` recognize those jobs, and `jobs` shows their exit status once they finish ([#24596](https://github.com/can1357/oh-my-pi/pull/24596) by [@alphastorm](https://github.com/alphastorm)).
- `todo append` rejects a non-empty `list` with guidance on the accepted format instead of silently dropping tasks ([#24286](https://github.com/can1357/oh-my-pi/issues/24286)).
- Local `read` requests accept audio clips starting at zero and clip or video-frame timestamps ending in `:00` ([#24613](https://github.com/can1357/oh-my-pi/pull/24613) by [@will-bogusz](https://github.com/will-bogusz)).
- Background job results and `wait` progress no longer include intermediate pipeline output. You can still inspect it explicitly through `proc://<id>/streams` ([#24279](https://github.com/can1357/oh-my-pi/issues/24279)).
- `wait` immediately explains when a parent agent and its subagents are waiting on one another, and an idle `wait` returns within 10 minutes ([#24146](https://github.com/can1357/oh-my-pi/issues/24146), [#24224](https://github.com/can1357/oh-my-pi/pull/24224) by [@ArcueidMP](https://github.com/ArcueidMP)).
- The setup wizard again previews each composer layout with its status line, including the default Status Band ([#23640](https://github.com/can1357/oh-my-pi/issues/23640), [#24171](https://github.com/can1357/oh-my-pi/pull/24171) by [@ArcueidMP](https://github.com/ArcueidMP)).
- Fixed `bash` pipelines that could skip or reorder input when a child process inherited the pipeline but left some input unread ([#23555](https://github.com/can1357/oh-my-pi/issues/23555), [#24225](https://github.com/can1357/oh-my-pi/pull/24225) by [@ArcueidMP](https://github.com/ArcueidMP)).
- Stop now stops the subagent you’re viewing without losing your draft, and returns queued messages to the editor. Agents running outside the session offer Kill but no longer show the misleading Stop turn action ([#24369](https://github.com/can1357/oh-my-pi/pull/24369) by [@Xytronix](https://github.com/Xytronix)).
- Multi-file `magic` edits work with the Antigravity CLI provider and no longer leave the editing session open ([#24285](https://github.com/can1357/oh-my-pi/pull/24285) by [@eggpeat](https://github.com/eggpeat)).
- Scripts on `PATH` are found by `omp bash` and `omp sh` on Windows and by `bash`, `sh`, and `zsh -o pathscript` in the bash tool ([#24331](https://github.com/can1357/oh-my-pi/issues/24331), [#24514](https://github.com/can1357/oh-my-pi/issues/24514)).
- On Chromium and cmux, `tab.waitForText()` accepts regular expressions, matches strings case-insensitively, and finds non-exact text matches inside open shadow roots ([#24405](https://github.com/can1357/oh-my-pi/pull/24405) by [@will-bogusz](https://github.com/will-bogusz), [#24625](https://github.com/can1357/oh-my-pi/pull/24625) by [@will-bogusz](https://github.com/will-bogusz)).
- Budgeted `history://` and `session://` views skip individual messages that are too large rather than returning an empty history ([#24421](https://github.com/can1357/oh-my-pi/pull/24421) by [@will-bogusz](https://github.com/will-bogusz)).
- Temporary browser profiles are cleaned up when the terminal closes during browser sign-in or an SDK process exits with a headless tab open ([#24506](https://github.com/can1357/oh-my-pi/pull/24506) by [@will-bogusz](https://github.com/will-bogusz)).
- Accessibility references from `tab.ariaSnapshot()` stay attached to their original elements as the page changes, and models that start with `tab.snapshot()` get an accessibility snapshot on the first call ([#24453](https://github.com/can1357/oh-my-pi/pull/24453) by [@will-bogusz](https://github.com/will-bogusz), [#24450](https://github.com/can1357/oh-my-pi/pull/24450) by [@will-bogusz](https://github.com/will-bogusz)).
- `tab.text()`, `tab.html()`, and `tab.extract()` wait for the page body on Chromium, WebKit, and Tern, including inside Chromium frames. WebKit and Tern keep readable pages open when a resource stalls and no longer mistake a previous page for the new one during navigation or reopening ([#24451](https://github.com/can1357/oh-my-pi/pull/24451) by [@will-bogusz](https://github.com/will-bogusz), [#24449](https://github.com/can1357/oh-my-pi/pull/24449) by [@will-bogusz](https://github.com/will-bogusz), [#24493](https://github.com/can1357/oh-my-pi/pull/24493) by [@will-bogusz](https://github.com/will-bogusz)).
- Completed Chromium browser calls return their results even when the page is busy. `tab.expect()` checks the page after the preceding click or `tab.act()`, rather than the earlier state ([#24516](https://github.com/can1357/oh-my-pi/pull/24516) by [@will-bogusz](https://github.com/will-bogusz), [#24517](https://github.com/can1357/oh-my-pi/pull/24517) by [@will-bogusz](https://github.com/will-bogusz)).
- Sessions with many subagents stay responsive when launching agents, opening Agent Hub, or reading `agent://` and `history://` after subagents finish ([#21921](https://github.com/can1357/oh-my-pi/pull/21921) by [@will-bogusz](https://github.com/will-bogusz)).
- Killing a background job or subagent reports its final status and last output once, without leaving a stale running entry or sending a second completion notice. SnapCompact preserves background job results and matching job and service output in archived history ([#24422](https://github.com/can1357/oh-my-pi/pull/24422) by [@will-bogusz](https://github.com/will-bogusz), [#23394](https://github.com/can1357/oh-my-pi/pull/23394) by [@will-bogusz](https://github.com/will-bogusz)).
- Eval’s `commit.draft()` no longer silently targets the session repository after a cell changes into a different repository. It identifies both repositories and asks for an absolute `repo` path ([#24463](https://github.com/can1357/oh-my-pi/pull/24463) by [@will-bogusz](https://github.com/will-bogusz)).
- `tab.frame()` accepts partial frame URLs on Chromium, WebKit, and Tern, using the same matching rules as `waitForUrl`, and lists the candidates when a match is ambiguous ([#21661](https://github.com/can1357/oh-my-pi/pull/21661) by [@will-bogusz](https://github.com/will-bogusz)).
- Chromium `text/` selectors match visible button labels with CSS capitalization or nonbreaking spaces. Browser `fill` and `type` recognize when a field reformats the entered value instead of reporting a failure ([#24497](https://github.com/can1357/oh-my-pi/pull/24497) by [@will-bogusz](https://github.com/will-bogusz), [#24495](https://github.com/can1357/oh-my-pi/pull/24495) by [@will-bogusz](https://github.com/will-bogusz)).
- Entering `/vibe` with an open checkpoint no longer causes repeated replies about being unable to run `rewind` ([#23720](https://github.com/can1357/oh-my-pi/issues/23720), [#24077](https://github.com/can1357/oh-my-pi/pull/24077) by [@wolfiesch](https://github.com/wolfiesch)).
- Sessions can be resumed and prompted again even if saved assistant messages lack model information, as in some imported sessions ([#24448](https://github.com/can1357/oh-my-pi/issues/24448)).
- Lines containing only tool commands no longer trigger a critical bash approval prompt just because a quoted argument contains shell metacharacters ([#24201](https://github.com/can1357/oh-my-pi/issues/24201)).
- Answers to `ask` forms survive `/shake`, automatic shake, and Spotlight compaction, so the agent doesn’t ask the same questions again ([#24075](https://github.com/can1357/oh-my-pi/issues/24075)).

## [19.8.14] - 2026-12-24

### Added

- Nix users can install prebuilt stable releases on Linux and macOS with `nix profile add github:can1357/oh-my-pi/nix-release` ([#23399](https://github.com/can1357/oh-my-pi/pull/23399) by [@CherkaSSH](https://github.com/CherkaSSH)).

## [19.8.13] - 2026-12-24

### Breaking Changes

- Import `splitPathAndSel`, `splitInternalUrlSel`, `InternalUrlSelectorSpec`, `LINE_RANGE_CHUNK_SOURCE`, and `splitUrlScheme` from `@oh-my-pi/pi-utils` ([#23843](https://github.com/can1357/oh-my-pi/pull/23843) by [@eggpeat](https://github.com/eggpeat)).
- Eval tool results now use `isError` instead of `hasError`. Update checks in your cells and tools; in Python, `result.isError` is `False` on success ([#24099](https://github.com/can1357/oh-my-pi/pull/24099) by [@alphastorm](https://github.com/alphastorm)).

### Added

- Configure Spotlight separately for file search and subagents. Set `spotlight.experiment.find` to `false` to keep judge-based file ranking in `find` while Spotlight shapes tool output, or use `task.agentSpotlightOverrides` to enable or disable Spotlight by exact subagent name ([#24102](https://github.com/can1357/oh-my-pi/pull/24102) by [@alphastorm](https://github.com/alphastorm), [#23691](https://github.com/can1357/oh-my-pi/issues/23691), [#24103](https://github.com/can1357/oh-my-pi/pull/24103) by [@alphastorm](https://github.com/alphastorm)).
- When an update changes the default for a setting you explicitly configured, omp prompts once to keep your value or try the new default, and explains the change.
- Use `/dose` with Muse Glimmer 1.5 on Stencil Cloud to apply, scale, or mix presets or adjust individual neurons. Use `/dose off` to disable the adjustments.

### Changed

- Click the first line of a mid-turn aside to fold it and see whether the request reached the agent. In Tern, asides and `/btw` notes have an always-visible fold chevron.
- With `steeringTarget: aside`, press Enter twice quickly to send a message directly to the running agent instead of opening an aside.
- When server compaction is unavailable, automatic compaction now prefers a background handoff that reuses the prompt cache and falls back to the next method if the handoff fails. To restore the old priority, put `snapcompact` before `handoff` in `compaction.methodOrder`.

### Fixed

- Compaction and stale-read cleanup now distinguish literal filenames such as `notes:-60` from line selections on `notes` ([#23843](https://github.com/can1357/oh-my-pi/pull/23843) by [@eggpeat](https://github.com/eggpeat)).
- List prices covered by a plan now display with a correctly positioned strikethrough in the model picker, `/models`, and model mentions.
- `commit.draft()` uses less memory when a large file has been edited and committed repeatedly, and now includes changes made by LSP renames and code actions ([#24011](https://github.com/can1357/oh-my-pi/pull/24011) by [@rmagur1203](https://github.com/rmagur1203), [#23670](https://github.com/can1357/oh-my-pi/issues/23670)).
- Handoffs and compaction summaries now include files named only inside an `edit` patch, including both paths when a file is moved ([#23429](https://github.com/can1357/oh-my-pi/pull/23429) by [@will-bogusz](https://github.com/will-bogusz)).
- Spotlight now keeps changes under the correct filename when shortening Git diffs ([#23432](https://github.com/can1357/oh-my-pi/pull/23432) by [@will-bogusz](https://github.com/will-bogusz)).
- Secrets display by label in summaries, guest prompts, message cards, tangent reports, and advisor notes. Secret names retain underscores, and display math is no longer mistaken for a secret ([#23975](https://github.com/can1357/oh-my-pi/pull/23975) by [@Xytronix](https://github.com/Xytronix)).
- `/context` and context estimates now reflect the tool definitions sent to the active model ([#23321](https://github.com/can1357/oh-my-pi/pull/23321) by [@wolfiesch](https://github.com/wolfiesch)).
- Terminal clicks now work on buttons in extension-rendered tool cards, including built-in tool overrides and cards shown inside a `bash` run ([#23894](https://github.com/can1357/oh-my-pi/pull/23894) by [@Gitter09](https://github.com/Gitter09)).
- Expanded custom slash-command prompts now appear above their replies ([#23910](https://github.com/can1357/oh-my-pi/issues/23910)).
- Extension Control Center search now ranks results by relevance and selects the best match ([#23963](https://github.com/can1357/oh-my-pi/pull/23963) by [@JamieJ5926](https://github.com/JamieJ5926)).
- In ACP mode, `bash` calls with `pty: true` now run without a terminal and return their output ([#23898](https://github.com/can1357/oh-my-pi/issues/23898)).
- When `python` resolves to a mise shim, the `bash` tool now honors the Python version pinned by the current directory's `mise.toml` ([#23880](https://github.com/can1357/oh-my-pi/issues/23880)).
- Full output from truncated `!` commands and direct RPC `bash` calls is now saved to a session log, linked in the terminal and available through the RPC `artifactId` ([#23205](https://github.com/can1357/oh-my-pi/issues/23205), [#23622](https://github.com/can1357/oh-my-pi/pull/23622) by [@woustachemaxd](https://github.com/woustachemaxd)).
- Fixed intermittent `/live` startup failures when using a custom `live.endpoint` ([#24017](https://github.com/can1357/oh-my-pi/pull/24017) by [@jackjinke](https://github.com/jackjinke)).
- `omp update` now uses Homebrew when an inactive mise shim forwards to a Homebrew installation ([#23964](https://github.com/can1357/oh-my-pi/pull/23964) by [@JamieJ5926](https://github.com/JamieJ5926)).
- Browser relay installation and sync now continue for other browsers when one browser's native host folder is unwritable. Installation also provides manual setup steps ([#23815](https://github.com/can1357/oh-my-pi/issues/23815)).
- Hindsight now warns when extraction fails after the server accepts a retain request ([#23957](https://github.com/can1357/oh-my-pi/pull/23957) by [@rgeraskin](https://github.com/rgeraskin)).
- Helper sessions no longer override the active session's skills and rules for unscoped `skill://` and `rule://` lookups ([#23595](https://github.com/can1357/oh-my-pi/pull/23595) by [@sjawhar](https://github.com/sjawhar)).
- ACP subagents now inherit MCP servers from `session/new.mcpServers` and `mcp.acpServers` and can read their `mcp://` resources ([#23390](https://github.com/can1357/oh-my-pi/issues/23390), [#23522](https://github.com/can1357/oh-my-pi/pull/23522) by [@azharpratama](https://github.com/azharpratama)).
- Rich-text pastes now keep `[image N]` markers aligned with attachment numbers after images are deleted or replaced ([#23952](https://github.com/can1357/oh-my-pi/pull/23952) by [@Xytronix](https://github.com/Xytronix)).
- `browser.open` can now reuse running Chrome instances launched through nested wrapper scripts ([#23907](https://github.com/can1357/oh-my-pi/pull/23907) by [@Maziar123](https://github.com/Maziar123)).
- Headless browser tabs now default to `en-US` formatting even on hosts with a different locale, and `tab.emulate({ locale: null })` restores that default ([#22507](https://github.com/can1357/oh-my-pi/issues/22507)).
- Browser tabs, JavaScript eval workers, and computer workers now close cleanly when asked to stop during startup ([#23501](https://github.com/can1357/oh-my-pi/pull/23501) by [@sjawhar](https://github.com/sjawhar)).
- `bash` no longer warns that a timeout was clamped when no timeout was explicitly requested ([#24003](https://github.com/can1357/oh-my-pi/issues/24003)).
- After restoring an interrupted turn, `proc://` now reports an unknown outcome for unfinished background Bash jobs, including those started from eval. Overlapping Bash calls now warn when later calls cannot access their background jobs ([#23566](https://github.com/can1357/oh-my-pi/issues/23566), [#24101](https://github.com/can1357/oh-my-pi/pull/24101) by [@alphastorm](https://github.com/alphastorm)).
- Concurrent writes to `local://` now work when the session's temporary directory is accessed through a symlink ([#23450](https://github.com/can1357/oh-my-pi/pull/23450) by [@asuffield](https://github.com/asuffield)).
- `lsp reload <file>` now detects moved or removed language-server executables ([#23811](https://github.com/can1357/oh-my-pi/issues/23811)).
- `/vibe` worker cards and job progress now show the worker's stage and estimated completion, including estimates for `vibe_send` follow-ups ([#23750](https://github.com/can1357/oh-my-pi/issues/23750)).
- Ratchet requests a rerun when a candidate is missing target or guardrail metrics from the matching reference row, and reverts the candidate if regrading recovers none of them ([#23733](https://github.com/can1357/oh-my-pi/pull/23733) by [@mattmireles](https://github.com/mattmireles)).
- Extension and hook `tool_result` handlers now have typed access to `write` result details such as `resolvedPath` ([#23648](https://github.com/can1357/oh-my-pi/pull/23648) by [@Mouriya-Emma](https://github.com/Mouriya-Emma)).
- Reading a version-specific PyPI URL now shows the requested release instead of the latest one ([#23575](https://github.com/can1357/oh-my-pi/issues/23575), [#23644](https://github.com/can1357/oh-my-pi/pull/23644) by [@holny](https://github.com/holny)).
- GitHub code search now labels file object IDs as blob SHAs, not commit SHAs ([#23571](https://github.com/can1357/oh-my-pi/issues/23571), [#23643](https://github.com/can1357/oh-my-pi/pull/23643) by [@holny](https://github.com/holny)).
- The all-projects resume picker now honors `--session-dir` both at launch and within a session ([#23598](https://github.com/can1357/oh-my-pi/pull/23598) by [@BeachFrontMT](https://github.com/BeachFrontMT)).
- With `steeringTarget: aside`, messages entered while an approval or question is pending now go to the agent and close the prompt. Completed aside cards no longer keep subsequent output out of terminal scrollback ([#24021](https://github.com/can1357/oh-my-pi/pull/24021) by [@Xytronix](https://github.com/Xytronix), [#23338](https://github.com/can1357/oh-my-pi/issues/23338), [#23371](https://github.com/can1357/oh-my-pi/pull/23371) by [@azharpratama](https://github.com/azharpratama)).
- Long group names in chat charts now wrap across two lines instead of truncating on the first line ([#23684](https://github.com/can1357/oh-my-pi/pull/23684) by [@koeria](https://github.com/koeria)).
- GLSL files now have syntax highlighting in Read and Write cards and are identified as GLSL by configured language servers ([#23853](https://github.com/can1357/oh-my-pi/issues/23853)).
- `/mcp list`, `/mcp test`, `/mcp reauth`, and server-name completion now consistently honor explicit MCP enablement and disablement ([#23373](https://github.com/can1357/oh-my-pi/issues/23373), [#23467](https://github.com/can1357/oh-my-pi/pull/23467) by [@azharpratama](https://github.com/azharpratama)).
- Codex forks now reuse the parent session's prompt cache for turns and compaction while keeping separate response histories ([#23836](https://github.com/can1357/oh-my-pi/pull/23836) by [@shoucandanghehe](https://github.com/shoucandanghehe)).
- `read` now explains when a range in a comma-separated selection reaches the line limit and how to continue ([#24088](https://github.com/can1357/oh-my-pi/pull/24088) by [@alphastorm](https://github.com/alphastorm)).
- When an `lsp` action cannot find a symbol on the specified line, it now suggests nearby lines containing that symbol. Requests canceled because files are changing are retried more reliably ([#24089](https://github.com/can1357/oh-my-pi/pull/24089) by [@alphastorm](https://github.com/alphastorm), [#24090](https://github.com/can1357/oh-my-pi/pull/24090) by [@alphastorm](https://github.com/alphastorm)).
- `apply_patch` now preserves patch lines that resemble diff headers and shows the differing lines when a patch cannot be matched ([#24091](https://github.com/can1357/oh-my-pi/pull/24091) by [@alphastorm](https://github.com/alphastorm), [#24092](https://github.com/can1357/oh-my-pi/pull/24092) by [@alphastorm](https://github.com/alphastorm)).
- Valid Dockerfiles no longer trigger false syntax warnings for valueless `RUN --mount` options or certain heredocs ([#24093](https://github.com/can1357/oh-my-pi/pull/24093) by [@alphastorm](https://github.com/alphastorm)).
- `grep` now tells you when an invalid regex was searched as literal text ([#24096](https://github.com/can1357/oh-my-pi/pull/24096) by [@alphastorm](https://github.com/alphastorm)).
- Printing a commit draft in eval now shows only its summary. `d.commit(subject, amend=True)` can reword HEAD with nothing selected; pass `allow_empty=True` if changes are awaiting review ([#24097](https://github.com/can1357/oh-my-pi/pull/24097) by [@alphastorm](https://github.com/alphastorm), [#24098](https://github.com/can1357/oh-my-pi/pull/24098) by [@alphastorm](https://github.com/alphastorm)).

## [19.8.12] - 2026-12-23

### Breaking Changes

- Tool calls and edits a model writes as plain text no longer run by default, since a file, web page or image can get a model to write one. The first time a model does it, omp shows what it tried to do and asks whether to dangerously enable them for that model for good (`tools.textToolCallModels`); `/text-tools` changes that later. A model that has made a regular tool call is refused without asking, and hosts known to support regular tool calls (OpenAI, Anthropic, Google, DeepSeek, Moonshot, Kimi Code and xAI on their own APIs) never run or offer them and ignore in-band `tools.format` values. With intent tracing on, a text call missing the intent its tool asks for is refused even when enabled. Models without native tool support have no tools until you allow it. Set `tools.textToolCalls: true` to allow them for every model on other hosts, or `false` to refuse them silently. Project settings cannot turn them on.
- All files of one `@@` or magic edit call must now be in the same repository, so text copied into an edit cannot redirect it to your home directory, another project or a git hook. Edits elsewhere take a call of their own.

### Added

- `omp auth-broker` and `omp auth-gateway` accept `-e` and `--no-extensions`, as `omp usage` does ([#23405](https://github.com/can1357/oh-my-pi/pull/23405) by [@Xytronix](https://github.com/Xytronix)).

### Changed

- Changed the default `steeringTarget` setting to `aside`, so messages sent while the agent works are answered right away in a side conversation and only actionable requests steer the active run.
- Long responses with many encrypted reasoning blocks use less CPU when secret redaction is active ([#23813](https://github.com/can1357/oh-my-pi/pull/23813) by [@DragonFSKY](https://github.com/DragonFSKY)).

### Fixed

- Sessions with server-managed context no longer compact or switch models just because the local transcript is large when the server reports enough headroom ([#22321](https://github.com/can1357/oh-my-pi/pull/22321) by [@jidibinlin](https://github.com/jidibinlin)).
- When a provider rejects a history rebuild, omp tries compaction up to twice in a row, then stops without switching models or silently continuing if the request still fails or compaction cannot help ([#22321](https://github.com/can1357/oh-my-pi/pull/22321) by [@jidibinlin](https://github.com/jidibinlin)).
- In Tern, a minimized aside or `/btw` note with long text now ends in an ellipsis instead of running past the edge of the transcript, and code in the request it passed on shows as code instead of with raw backticks.
- Sessions and auto-compactions waiting for a usage limit to reset now continue within seconds when you sign in with another usable account, including from a different omp process ([#24007](https://github.com/can1357/oh-my-pi/issues/24007)).
- Prompts already saved in `history.db` are kept when saving a prompt finds only its write-ahead log (`history.db-wal`) damaged while omp is running ([#24012](https://github.com/can1357/oh-my-pi/pull/24012) by [@Xytronix](https://github.com/Xytronix)).
- `omp plugin doctor` can check whether enabled npm, git, or linked plugin extensions fail to load (such as one importing `@earendil-works/pi-tui`) when opted in via `plugins.doctor.loadExtensions: true` in `config.yml` or `--load-extensions` ([#23995](https://github.com/can1357/oh-my-pi/issues/23995)).
- Fixed `omp update` upgrading Node instead of omp when omp was installed with `npm install -g` under a Node that mise manages ([#23993](https://github.com/can1357/oh-my-pi/issues/23993)).
- `--model provider/id:level` now works for models an extension registers, instead of failing with `Model "…" not found` ([#23987](https://github.com/can1357/oh-my-pi/issues/23987)).
- Gemini models behind an Anthropic-compatible proxy no longer get stuck on HTTP 400 `missing a thought_signature` after their reasoning mentions a hidden secret ([#23977](https://github.com/can1357/oh-my-pi/issues/23977)).
- Fixed sessions getting stuck on repeated HTTP 500s after a shake with proxies that check signed history: shortening a reply now also drops its signed empty thinking ([#23979](https://github.com/can1357/oh-my-pi/issues/23979)).
- Secrets in `/btw` questions and answers now show as their label, as in the main transcript, instead of as math ([#23972](https://github.com/can1357/oh-my-pi/pull/23972) by [@Xytronix](https://github.com/Xytronix)).
- A run whose reasoning-only `length` stops are separated by completed tool calls now keeps recovering instead of giving up ([#23962](https://github.com/can1357/oh-my-pi/pull/23962) by [@JamieJ5926](https://github.com/JamieJ5926)).
- Held system prompt and tool changes now also apply when an extension's `context` hook removes an already-sent message or puts it back, not only when it edits one ([#23936](https://github.com/can1357/oh-my-pi/issues/23936)).
- Messages after several parallel `wait` calls interrupted together now reach terminal scrollback, live and after resuming the session ([#23920](https://github.com/can1357/oh-my-pi/issues/23920)).
- Switching sessions no longer keeps a running subagent's yield payloads and nested results in memory while something still holds the subagent rows the switch dropped ([#23917](https://github.com/can1357/oh-my-pi/pull/23917) by [@sjawhar](https://github.com/sjawhar)).
- In Tern, clicking into a `/git` text field, such as the commit summary, no longer stops typing after one letter ([#23900](https://github.com/can1357/oh-my-pi/pull/23900) by [@f81](https://github.com/f81)).
- In Tern, `/pause` now updates its settlement status to "Paused — ready to suspend" and clears the unsettled turn and job counts once in-flight work finishes ([#23897](https://github.com/can1357/oh-my-pi/pull/23897) by [@jackjinke](https://github.com/jackjinke)).
- In Tern, compaction no longer shows messages of a long chat twice for a moment when rows above them go away ([#23866](https://github.com/can1357/oh-my-pi/pull/23866) by [@Xytronix](https://github.com/Xytronix)).
- The daemon now honors `OMP_DAEMON_IDLE_GRACE_MS` for how long it lingers after its last client disconnects, including `-1` for no idle exit (while `0` keeps the 3 s default), and a grace past the timer limit no longer shuts it down at once ([#23847](https://github.com/can1357/oh-my-pi/pull/23847) by [@eggpeat](https://github.com/eggpeat)).
- Timed-out eval `wait()` calls now cache already-finished handles before raising `TimeoutError`, and `wait()` with `raise_errors=False` / `raiseErrors: false` places unresolvable handles in their result slot while still waiting on running siblings ([#23829](https://github.com/can1357/oh-my-pi/pull/23829) by [@eggpeat](https://github.com/eggpeat)).
- OpenAI-compatible model discovery now keeps the advertised `minimal` reasoning level instead of silently switching to `low` ([#23821](https://github.com/can1357/oh-my-pi/pull/23821) by [@vladon](https://github.com/vladon)).
- `lsp` `code_actions` now waits for fresh diagnostics when cached diagnostics are missing or from an older document version, such as immediately after applying a quick fix ([#23790](https://github.com/can1357/oh-my-pi/pull/23790) by [@eggpeat](https://github.com/eggpeat)).
- On Windows, cancelling or timing out a queued Python eval cell while another cell is running now cancels only the queued cell instead of interrupting the active cell or killing the shared Python kernel ([#23787](https://github.com/can1357/oh-my-pi/pull/23787) by [@eggpeat](https://github.com/eggpeat)).
- One-shot requests such as annotate summaries, session titles, commit messages, image questions, and memory extraction no longer leave an Antigravity CLI process and its conversation files running after finishing ([#23786](https://github.com/can1357/oh-my-pi/pull/23786) by [@eggpeat](https://github.com/eggpeat)).
- Surfaced `@smol` model call failures during smolscan compaction so plain `/compact` falls back to the next configured method and `/compact smolscan` reports the error instead of committing deterministic fallback marks ([#23773](https://github.com/can1357/oh-my-pi/pull/23773) by [@SlimeSB](https://github.com/SlimeSB)).
- `history://<id>` for a running subagent homed on another thread now shows every turn, including those compacted away, instead of only the post-compaction context ([#23772](https://github.com/can1357/oh-my-pi/pull/23772) by [@eggpeat](https://github.com/eggpeat)).
- MCP prompt commands now treat positional paths or URLs containing `=` as positional values and validate required prompt arguments locally before calling the server ([#23742](https://github.com/can1357/oh-my-pi/pull/23742) by [@comicchang](https://github.com/comicchang)).
- `/live` now accepts additional Codex voices such as Haetsal and Hanul even when the ChatGPT voice picker omits them ([#23722](https://github.com/can1357/oh-my-pi/pull/23722) by [@devgony](https://github.com/devgony)).
- Fixed background groups such as `(a & b & wait) &` losing output from the commands they wait for ([#23560](https://github.com/can1357/oh-my-pi/issues/23560), [#23679](https://github.com/can1357/oh-my-pi/pull/23679) by [@shoucandanghehe](https://github.com/shoucandanghehe)).
- Running omp in macOS terminals without Mode 2031 notifications (such as Terminal.app) now follows system dark/light switches automatically ([#23645](https://github.com/can1357/oh-my-pi/pull/23645) by [@yukeyao20-star](https://github.com/yukeyao20-star)).
- On Windows, `read`, `write`, `edit`, `grep`, and other file tools resolve `/tmp/...` to the system temp directory, matching `bash`, and `bash` no longer treats `/\host\share` UNC paths as `/tmp` ([#23611](https://github.com/can1357/oh-my-pi/pull/23611) by [@c-w-z](https://github.com/c-w-z)).
- `edit` patch mode now reports the missing `diff` clearly on rename-only `update` entries before rename validation, and `edit` error displays shorten home paths to `~` ([#23586](https://github.com/can1357/oh-my-pi/pull/23586) by [@phuongvonesto](https://github.com/phuongvonesto)).
- Subagents waiting on background work now hand off running bash jobs (or surface the pending-job notice) immediately when a wake turn yields or hits its soft request budget ([#23499](https://github.com/can1357/oh-my-pi/pull/23499) by [@RiriAgent](https://github.com/RiriAgent)).
- `worktree add` now checks Windows volume block-clone support up front and stays silent on expected unsupported-filesystem fallbacks in `auto` mode and under `--quiet` ([#22373](https://github.com/can1357/oh-my-pi/issues/22373), [#23492](https://github.com/can1357/oh-my-pi/pull/23492) by [@baisiqi6](https://github.com/baisiqi6)).
- Fixed extension web search hooks being skipped for custom-API models when the built-in grounding backend does not support their API ([#23414](https://github.com/can1357/oh-my-pi/pull/23414) by [@Xytronix](https://github.com/Xytronix)).
- `omp auth-broker` and `omp auth-gateway serve` support opt-in extension provider discovery via `auth.broker.extensions` / `auth.gateway.extensions` in `config.yml` (or explicit `-e` files), skip broken ones with a warning, and malformed `oauth.modifyModels` output no longer crashes discovery ([#23405](https://github.com/can1357/oh-my-pi/pull/23405) by [@Xytronix](https://github.com/Xytronix)).
- Pausing a goal no longer triggers hidden todo reminders that restart the agent while it waits on you ([#22752](https://github.com/can1357/oh-my-pi/issues/22752)).
- Fixed marketplace plugins pinned by `sha` installing different code when the plugin's repository has a branch named after that SHA (same flaw as CVE-2026-86063); installs now fail unless the exact pinned commit is checked out, and `sha` must be a full commit SHA. Reported by 2cb2 ([@anagnorisis2peripeteia](https://github.com/anagnorisis2peripeteia)).

## [19.8.11] - 2026-12-23

### Added

- Threshold handoffs between turns can reuse the conversation's warm cache on providers that opt in with `"handoff-session": "live"` ([#23948](https://github.com/can1357/oh-my-pi/issues/23948)).
- Extensions can use new rule directives without failing on omp versions that lack them, through `optionalRules` in `registerProvider` or a `pi.supportsCatalogRule(name)` check ([#23949](https://github.com/can1357/oh-my-pi/issues/23949)).
- `sideTurnCache` can be set per model in `models.yml` and by extensions ([#23950](https://github.com/can1357/oh-my-pi/issues/23950)).

### Changed

- Mid-turn asides now park at their query position in the transcript as soon as they are minimized, when `ask`/approval or main's answer takes over, or once stale during long runs; collapsed asides and `/btw` notes render as a thin single line, `/btw` offers actionable steers by default with a clickable send action and `Alt+I` in Tern, and both rewrite steers into concrete standalone prompts.
- Automatic threshold compaction now skips `handoff` in favor of the next usable method when the handoff would miss the model's prompt cache ([#23947](https://github.com/can1357/oh-my-pi/issues/23947)).
- Automatic forked side turns (`title-fork`, subagent completion probes, speculative/bridge/idle `handoff`, composer and precise predictions, and idle recaps) now respect each model's `side-turn-cache` capability, avoiding cold full-transcript replays on stateful transports such as `antigravity-acp` ([#23932](https://github.com/can1357/oh-my-pi/issues/23932), [#21841](https://github.com/can1357/oh-my-pi/issues/21841)).

### Fixed

- An extension that takes over a provider registered by another extension now keeps its own request, image, web search, and discovery hooks and rules, and a rejected takeover leaves the current one untouched.
- Pressing Escape right after approving a plan or continuing with `.` stops only that turn, instead of sometimes rewinding the session to before your last typed prompt and dropping the work since.

## [19.8.10] - 2026-12-22

### Added

- With Steering Target set to `aside`, `Tab` on an empty prompt minimizes the open aside above it; a shown prediction still takes `Tab` first
- The Fireworks Tier setting now also applies to Fireworks Nexus models that have a Priority lane ([#23851](https://github.com/can1357/oh-my-pi/pull/23851) by [@eggpeat](https://github.com/eggpeat)).
- Added a hidden `--resume-prefix '<json argv array>'` flag so launchers that wrap omp are kept when a terminal restores the session ([#21064](https://github.com/can1357/oh-my-pi/pull/21064) by [@Dangerboi](https://github.com/Dangerboi))
- `omp usage reset` and `/usage reset` list each saved reset's id and title, and for Claude the limits it clears; the `/usage reset` picker shows the selected account's resets too ([#19894](https://github.com/can1357/oh-my-pi/pull/19894) by [@Xytronix](https://github.com/Xytronix)).

### Changed

- Changed the `advisor` role to try its own model preferences before the `slow` chain when no advisor or slow role is configured, so Claude-only logins review with a different model than the default
- In Tern, interactive (`pty`) commands open in a compact terminal floating at the top of the pane instead of a sheet covering the chat.
- In Tern, `/btw` answers now look like mid-turn asides, open and minimized, and their text and code blocks select and copy like the agent's own replies. Right-click the question for the side chat's own actions.
- In Tern, the minimize button on a mid-turn aside now shows only while the pointer is on the aside, like the buttons on a `/btw` answer.

### Fixed

- Bash calls in Zed and other ACP editors now always run in omp's own shell, so built-in utilities, internal URLs and persistent shell state work there. Zed still shows a live terminal for each command, with its colors
- When an editor starts omp on another machine (`ssh host omp acp`), omp now reads and writes its own files instead of same-named files on the editor's machine, and says so
- Starting omp from a source checkout no longer repoints Chrome's browser relay at that checkout
- Zed and other ACP editors now show one line when a background job finishes, instead of the full notice written for the model
- In Tern, mid-turn asides no longer show a "/btw answer ready" message when they finish.
- `/usage` now shows how far a window past its limit is used (for example, `107% used` in red) instead of `0% free` or `100%`.
- Opening a folder that came with its own `.git` (an unpacked archive, a shared drive) no longer runs commands set in that repository's git config ([#23864](https://github.com/can1357/oh-my-pi/issues/23864)).
- Ollama and Ollama Cloud decision models such as Clef now work as the `judge` role without a `models.yml` entry, instead of failing with HTTP 400 and falling back to the next judge ([#23859](https://github.com/can1357/oh-my-pi/issues/23859)).
- `omp usage reset` and `/usage reset` take `<provider>/<credential id>:<credit id>` to spend exactly that saved reset, refuse a bare target when the account holds resets that clear different limits, show per-reset rows in the `/usage reset` picker, name the expiring grant in the expiry banner, and hold wider automatic Claude restores when a narrower grant is banked ([#19894](https://github.com/can1357/oh-my-pi/pull/19894) by [@Xytronix](https://github.com/Xytronix)).
- Fixed an Anthropic `403 oauth_not_allowed_for_organization` on a failover account also blocking the healthy pinned account for seven days ([#23357](https://github.com/can1357/oh-my-pi/issues/23357), [#23521](https://github.com/can1357/oh-my-pi/pull/23521) by [@azharpratama](https://github.com/azharpratama)).
- Fixed sessions leaving out images after model discovery reported image support when `models.yml` sets the model's `contextWindow` ([#23840](https://github.com/can1357/oh-my-pi/pull/23840) by [@pedropaulovc](https://github.com/pedropaulovc))
- Reading a PowerPoint deck now shows speaker notes under the slide they belong to ([#23856](https://github.com/can1357/oh-my-pi/pull/23856) by [@wolfiesch](https://github.com/wolfiesch))
- Keyless Exa web search results include page excerpts and publication dates again instead of only titles and links ([#23461](https://github.com/can1357/oh-my-pi/pull/23461) by [@tuschla](https://github.com/tuschla)).
- Web search queries that contain prose such as `Agent host: tgrep ...` are no longer turned into a `site:` filter that returns nothing; `site: example.com` with a space still filters by domain ([#23462](https://github.com/can1357/oh-my-pi/pull/23462) by [@tuschla](https://github.com/tuschla)).
- Web search queries such as `Retry after: 5 seconds` keep the word after `after:`, `before:`, `since:` or `until:` when it is not a date, instead of silently dropping it ([#23464](https://github.com/can1357/oh-my-pi/pull/23464) by [@tuschla](https://github.com/tuschla)).
- Threshold compaction now stops once spotlight and shake together free enough context, instead of judging each by its own savings and running the next method anyway ([#23549](https://github.com/can1357/oh-my-pi/pull/23549) by [@sharifhh](https://github.com/sharifhh)).
- Edit, Rewind and Fork now list a prompt started with `/skill:<name>`, which was silently missing from the branch picker. ([#23731](https://github.com/can1357/oh-my-pi/pull/23731) by [@mattmireles](https://github.com/mattmireles))
- Fixed local memory consolidation keeping the oldest raw memories and cutting mid-age entries in half when the corpus exceeds its prompt budget; it now keeps the newest whole entries and drops the oldest ([#23681](https://github.com/can1357/oh-my-pi/issues/23681)).
- `omp usage` and `omp usage --json` now fail with an error when the auth broker's usage fetch fails, instead of exiting 0 with every account listed as having no usage data ([#23725](https://github.com/can1357/oh-my-pi/pull/23725) by [@baekjosh](https://github.com/baekjosh)).
- `ast_grep` reports when a URL could not be fetched instead of saying no matches were found ([#23428](https://github.com/can1357/oh-my-pi/pull/23428) by [@will-bogusz](https://github.com/will-bogusz))

## [19.8.9] - 2026-12-22

### Added

- Enable `thinkingTitles` to see what Claude is working on in the thinking block and on the working line.
- Use Grok Voice 3.0 for Stencil Cloud `/live` calls by setting `live.model` to `xai/grok-voice-3.0`. Calls use the local microphone and speakers, not the remote viewer’s. Switch between GPT-Live and Grok Voice during a call by pressing `m` or clicking the model name in Tern. The call reconnects with the conversation so far and remembers your choice for the session.
- Use `generate_image` with just a Stencil login. It falls back to Grok Imagine Image 2.0 when no other image provider is available.
- Minimize mid-turn asides to one line with `Alt+S` (`app.btw.fold`) or Tern’s minimize button. Asides also minimize when you send another aside or the agent finishes its turn, but requests passed to the agent stay visible. In Tern, `Alt+S` minimizes the `/btw` note instead if it’s newer than the latest aside.
- Connect Neuralwatt models with `/login neuralwatt` or `NEURALWATT_API_KEY`. `/usage` and `omp usage` show free energy and its 14-day history, subscription energy, API credits, and this month’s metered cost ([#23831](https://github.com/can1357/oh-my-pi/pull/23831) by [@dany-on-demand](https://github.com/dany-on-demand)).

### Changed

- Claude Opus 5.6 and Sonnet 5.6 now discard turns that fail schema validation and retry them up to three times.

### Fixed

- `after_provider_response` now includes the signing credential ID so extensions can attribute rate-limit headers to the correct stored account ([#23841](https://github.com/can1357/oh-my-pi/issues/23841)).
- With Hide Thinking Blocks enabled, Tern now shows a live `Thinking…` indicator without revealing reasoning text or leaving an entry in chat history ([#23830](https://github.com/can1357/oh-my-pi/issues/23830)).
- Tern now shows a `/btw` question below the mid-turn aside that preceded it.
- GPT-6.3 Astra sessions no longer fail with `audio_too_large` after accumulating more than 64 MiB of decoded audio. Requests omit the oldest recordings as needed and include notes pointing to their sources so they can be retrieved ([#23115](https://github.com/can1357/oh-my-pi/pull/23115) by [@YupiG123](https://github.com/YupiG123), [#23848](https://github.com/can1357/oh-my-pi/pull/23848) by [@camjac251](https://github.com/camjac251)).
- `/usage` and `omp usage` now label overdrawn dollar balances as debt instead of showing a negative amount left.
- Spotlight no longer rewrites `read`, `bash`, or `eval` results consumed by programs through Eval or shell commands, so those programs receive the full output ([#23491](https://github.com/can1357/oh-my-pi/pull/23491) by [@eggpeat](https://github.com/eggpeat)).
- LSP `code_actions` now targets diagnostics on the requested line, so a quick fix no longer edits an earlier line with the same fix title ([#23576](https://github.com/can1357/oh-my-pi/pull/23576) by [@eggpeat](https://github.com/eggpeat)).
- Circular model fallback chains now end the turn with an error instead of switching models indefinitely ([#23537](https://github.com/can1357/oh-my-pi/pull/23537) by [@eggpeat](https://github.com/eggpeat)).
- The idle status-line clock now starts and stops with time-limited `/loop` mode ([#23775](https://github.com/can1357/oh-my-pi/pull/23775) by [@eggpeat](https://github.com/eggpeat)).
- Eval `agent()` handles remain usable across later cells after completed jobs leave the job list, preserving access to results and structured data through `wait()`, `handle.wait()`, `handle.status`, and `handle.cancel()` ([#23788](https://github.com/can1357/oh-my-pi/pull/23788) by [@eggpeat](https://github.com/eggpeat)).
- Completed background shell commands now save their full output to the advertised `local://` file, which remains readable after the job leaves the list ([#23781](https://github.com/can1357/oh-my-pi/pull/23781) by [@eggpeat](https://github.com/eggpeat)).
- Moving a session to another project or starting a new ephemeral session no longer carries the previous project’s memory into the system prompt ([#23779](https://github.com/can1357/oh-my-pi/pull/23779) by [@eggpeat](https://github.com/eggpeat)).
- `write` now reports when automatic formatting changes the saved file so follow-up edits can use the actual on-disk content ([#23776](https://github.com/can1357/oh-my-pi/pull/23776) by [@eggpeat](https://github.com/eggpeat)).
- `tab.observe({ viewportOnly: true })` now stops promptly when its deadline expires or the caller cancels it ([#23777](https://github.com/can1357/oh-my-pi/pull/23777) by [@eggpeat](https://github.com/eggpeat)).
- SQLite `?q=` and `?where=` reads now preserve literal `+` signs so arithmetic and date modifiers run as written ([#23774](https://github.com/can1357/oh-my-pi/pull/23774) by [@eggpeat](https://github.com/eggpeat)).
- Enabling an MCP server now respects disabled project MCP configuration: it neither loads project server definitions nor sends the project’s Exa key ([#23768](https://github.com/can1357/oh-my-pi/pull/23768) by [@eggpeat](https://github.com/eggpeat)).
- Configured Exa MCP servers now stay connected when native Exa is disabled or when `web_search` cannot use Exa because `providers.webKeyless` is off and no Exa key is configured ([#23768](https://github.com/can1357/oh-my-pi/pull/23768) by [@eggpeat](https://github.com/eggpeat)).
- Resuming an idle chat no longer incurs duplicate prompt-cache charges when an MCP server connects during the first request.

## [19.8.8] - 2026-12-21

### Fixed

- Models that cannot turn thinking off no longer offer Off as a thinking level; choosing it applies their lowest effort

## [19.8.7] - 2026-12-21

### Breaking Changes

- Collab guests no longer run their own turns. Scheduled prompts in the host transcript, `/btw`, and continue or retry actions now run on the host, keeping guest credentials away from the host’s model endpoint.
- `set_host_tools` now rejects tool names beginning with `mcp__`, which is reserved for MCP tools. Rename host tools that use this prefix ([#23058](https://github.com/can1357/oh-my-pi/issues/23058)).

### Added

- Custom providers serving SubQ models can enable redacted `rt1` reasoning traces with `encryptedReasoningTrace` in `models.yml` ([#23704](https://github.com/can1357/oh-my-pi/pull/23704) by [@RONNCC](https://github.com/RONNCC)).
- Tern supports model suffixes like `:high:fast` and lets you steer, stop, kill, or switch models for multiple running or queued agents at once.
- Disable `task.capEffortAtParent` to let subagents use their configured reasoning effort even when it exceeds their parent’s. The cap remains on by default ([#23614](https://github.com/can1357/oh-my-pi/pull/23614) by [@turgaybulut](https://github.com/turgaybulut)).
- Set `modelRoleStorage: session` to save `/models` role edits and preset switches with the current session. Resuming restores them without changing your config or new-session defaults ([#23675](https://github.com/can1357/oh-my-pi/pull/23675) by [@brymko](https://github.com/brymko)).
- Tern’s native view can handle extension links registered with `pi.registerLinkScheme`. Views that advertise `links` emit `link_activate` on click, just like the terminal ([#23683](https://github.com/can1357/oh-my-pi/pull/23683) by [@materemias](https://github.com/materemias)).
- Add Markdown files under `~/.omp/agent/model-instructions/` or `.omp/model-instructions/` to insert model-specific instructions into a named system prompt section. Frontmatter globs select which models receive them ([#23546](https://github.com/can1357/oh-my-pi/pull/23546) by [@wolfiesch](https://github.com/wolfiesch)).
- Connect to Sarvam Token Factory models with `/login sarvam` or `SARVAM_API_KEY` ([#22986](https://github.com/can1357/oh-my-pi/pull/22986) by [@vikashmaddi-sarvam](https://github.com/vikashmaddi-sarvam)).
- Desktop and Chrome relay cursors show the acting agent’s colors. Set `tools.agentCursorStyle` to choose a light or dark arrow ([#23503](https://github.com/can1357/oh-my-pi/pull/23503) by [@will-bogusz](https://github.com/will-bogusz)).
- RPC clients can display a live microphone meter using `dictation_levels` events, emitted up to 10 times per second while recording ([#23476](https://github.com/can1357/oh-my-pi/pull/23476) by [@pasquale95](https://github.com/pasquale95)).
- RPC clients receive `todo_updated` events for todo changes made outside the `todo` tool, including by subagents. ACP clients receive the same changes as plan updates ([#23533](https://github.com/can1357/oh-my-pi/pull/23533) by [@pasquale95](https://github.com/pasquale95)).
- RPC clients can run `/loop` in prompt or compact mode with count or duration limits and `--while` or `--until` conditions. Track progress with `get_state.loop` or `loop_updated`, pause with `abort`, or end the loop by switching sessions. Reset mode is not supported ([#23610](https://github.com/can1357/oh-my-pi/pull/23610) by [@pasquale95](https://github.com/pasquale95)).
- RPC clients can use `/goal <objective>` to create a goal and start its first turn, manage it with `set`, `show`, `pause`, `resume`, `drop`, and `budget`, or start an interview with `/guided-goal` ([#23618](https://github.com/can1357/oh-my-pi/pull/23618) by [@pasquale95](https://github.com/pasquale95)).
- Collab guests now see the same model fallback warning as the host when a retry switches models ([#22984](https://github.com/can1357/oh-my-pi/pull/22984) by [@mttzzz](https://github.com/mttzzz)).
- ACP clients now receive tool approval requests as permission cards attached to the relevant tool call ([#21473](https://github.com/can1357/oh-my-pi/pull/21473) by [@Phoenix-](https://github.com/Phoenix-)).

### Changed

- `/switch` and `/models` show each provider’s models as they arrive. Opening either command refreshes lists older than five minutes and retries failed providers in the background.
- Explicit agent addresses take precedence over the chat you’re viewing, and you can address the focused agent directly from the composer.
- Long sessions spend less time saving messages and checking compaction state. Status-line updates are also faster when the `tree` segment is disabled ([#22680](https://github.com/can1357/oh-my-pi/pull/22680) by [@itskaism](https://github.com/itskaism), [#23024](https://github.com/can1357/oh-my-pi/pull/23024) by [@itskaism](https://github.com/itskaism), [#22672](https://github.com/can1357/oh-my-pi/pull/22672) by [@itskaism](https://github.com/itskaism)).
- Concurrent omp sessions share stdio MCP server processes by default, including servers that require a startup handshake.
- Spotlight automatically reactivates within a minute of subscribing if it was disabled because of a missing or unpaid plan (HTTP 402).
- `read` uses your GitLab token or `glab` login for gitlab.com URLs, supporting private projects, READMEs, merge requests, and issues, including in nested groups. It can renew expired `glab` credentials, and slow or failed `glab` lookups no longer hold up reads ([#23281](https://github.com/can1357/oh-my-pi/pull/23281) by [@connect-kai](https://github.com/connect-kai)).
- Text-only terminals show a short `/copy` hint instead of raw inline SVG when SVG rendering is enabled ([#23146](https://github.com/can1357/oh-my-pi/pull/23146) by [@Yahiro025](https://github.com/Yahiro025)).

### Fixed

- Eval `commit` writes portable symlink targets on Windows, preserves symlinks checked out as plain files with `core.symlinks=false`, and keeps executable bits unchanged on text-only edits with `core.fileMode=false` ([#22893](https://github.com/can1357/oh-my-pi/issues/22893), [#22923](https://github.com/can1357/oh-my-pi/issues/22923)).
- When redrawing a snapcompact archive for another model, omp includes as many frames as that model’s request budget allows instead of stopping at 3 MB ([#23689](https://github.com/can1357/oh-my-pi/pull/23689) by [@materemias](https://github.com/materemias)).
- Fixed Bun 1.5 startup failures involving the legacy Pi compatibility module or extensions that import `@oh-my-pi/pi-natives` in npm installations ([#23748](https://github.com/can1357/oh-my-pi/pull/23748) by [@H4vC](https://github.com/H4vC)).
- Closed sessions now release their conversation messages from memory ([#23748](https://github.com/can1357/oh-my-pi/pull/23748) by [@H4vC](https://github.com/H4vC)).
- SDK model resolution no longer mutates caller-provided model lists ([#23748](https://github.com/can1357/oh-my-pi/pull/23748) by [@H4vC](https://github.com/H4vC)).
- Chrome relay’s `tab.waitForDownload()` now returns files from resumed downloads and downloads that finish while omp is detached or the tab worker is shutting down. Later waits no longer pick up downloads older than five minutes ([#23760](https://github.com/can1357/oh-my-pi/pull/23760) by [@H4vC](https://github.com/H4vC), [#23160](https://github.com/can1357/oh-my-pi/pull/23160) by [@nick-maderight](https://github.com/nick-maderight)).
- Session change tracking now includes files written by Node and Bun programs launched by omp.
- Fixed intermittent Chromium timeouts when rendering PDF pages as images ([#23805](https://github.com/can1357/oh-my-pi/pull/23805) by [@H4vC](https://github.com/H4vC)).
- Tern keeps the conversation visible while a hibernating chat wakes up.
- Redirected and piped output now appears live in bash cards and wait-card consoles, and remains available in the jobs sheet for completed background jobs.
- Chromium-based browser sessions display valid UTF-8 local HTML correctly even when the file does not declare an encoding.
- `omp --help` and shell completions now list `--session`, `--fork`, `--plugin-dir`, `--trusted-extension`, `--provider-session-id`, and `--prompt-cache-key` ([#23780](https://github.com/can1357/oh-my-pi/pull/23780) by [@eggpeat](https://github.com/eggpeat)).
- Replacing `time.sleep` in a Python eval cell no longer causes sustained 100% CPU usage ([#23707](https://github.com/can1357/oh-my-pi/pull/23707) by [@mavliev](https://github.com/mavliev)).
- `omp worktree clear` no longer deletes live PR checkouts created with Git’s `worktree.useRelativePaths` option ([#23505](https://github.com/can1357/oh-my-pi/pull/23505) by [@camjac251](https://github.com/camjac251)).
- Failed `@@:find` edits no longer suggest ready-to-apply replacements for unrelated text ([#23431](https://github.com/can1357/oh-my-pi/pull/23431) by [@will-bogusz](https://github.com/will-bogusz)).
- `lsp diagnostics *` uses the project’s TypeScript compiler or `tsc` on `PATH`. If neither is installed, it skips the check rather than downloading a package ([#23729](https://github.com/can1357/oh-my-pi/issues/23729)).
- XLSX, PPTX, and EPUB files now open correctly when their XML uses non-default namespace prefixes ([#23567](https://github.com/can1357/oh-my-pi/issues/23567)).
- Restarting, quitting, or receiving SIGTERM no longer hangs at high CPU usage while a subagent has a tool call running ([#23596](https://github.com/can1357/oh-my-pi/issues/23596)).
- `read` displays shell scripts and configuration files served over HTTP as text rather than treating them as binary ([#23109](https://github.com/can1357/oh-my-pi/issues/23109)).
- `/session info` no longer displays `Title: undefined` for unnamed sessions in RPC, ACP, or focused subagent views ([#22975](https://github.com/can1357/oh-my-pi/issues/22975)).
- Extensions running in compiled binaries can import `@oh-my-pi/pi-coding-agent/goals/guided-interview` and other `goals` modules ([#22268](https://github.com/can1357/oh-my-pi/issues/22268)).
- Tern immediately hides agent cards when the Agents tray or Pinned Agents is turned off, while keeping agent mentions and actions available. Pinned previews and model badges follow session settings, and completed tangent jobs clear their running notes even with the tray off ([#23627](https://github.com/can1357/oh-my-pi/pull/23627) by [@Xytronix](https://github.com/Xytronix)).
- RPC hosts started with `--no-ui` no longer list the unavailable `/plan` command.
- `/goal budget` rejects suffixes such as `12k` instead of silently setting a budget of 12 tokens.
- `omp update` updates mise-managed installs through mise using the configured tool name, including aliases like `oh-my-pi`, instead of overwriting the binary ([#23624](https://github.com/can1357/oh-my-pi/pull/23624) by [@a-glapinski](https://github.com/a-glapinski)).
- Initial analysis in Ghidra, IDA, and Binary Ninja stops when the originating subagent or session ends, or when omp exits.
- Opening or closing a session no longer fails if the shared session daemon restarts or upgrades mid-request. Active sessions can continue writing ([#23736](https://github.com/can1357/oh-my-pi/issues/23736)).
- LSP references, rename previews, and other read-only queries recover from transient `content modified` errors when another file changes mid-query ([#23572](https://github.com/can1357/oh-my-pi/issues/23572)).
- `grep` skips and reports missing entries in semicolon-separated path lists instead of searching unintended paths ([#23568](https://github.com/can1357/oh-my-pi/issues/23568)).
- Subagent turns aborted by the provider without an error are reported as aborted with no reported cause, not as cancelled by the caller ([#23574](https://github.com/can1357/oh-my-pi/issues/23574)).
- `@` completion no longer lists a running session twice.
- Tab completion in `/prewalk restart` no longer replaces model roles such as `@plan` or `@default` with file paths ([#22960](https://github.com/can1357/oh-my-pi/issues/22960)).
- `--restore`, anonymized dumps, and `history://` no longer report `changes.jsonl` as a subagent ([#22953](https://github.com/can1357/oh-my-pi/issues/22953)).
- Local memory no longer extracts resumed sessions that are still active in another project and uses the latest session write to track extraction freshness ([#22997](https://github.com/can1357/oh-my-pi/issues/22997)).
- Clearing search in the Extension Control Center restores the full list for the active tab after toggling an extension or switching tabs ([#23625](https://github.com/can1357/oh-my-pi/issues/23625), [#23632](https://github.com/can1357/oh-my-pi/pull/23632) by [@woustachemaxd](https://github.com/woustachemaxd)).
- Tern’s Files pane correctly follows working directories on Windows network shares ([#23619](https://github.com/can1357/oh-my-pi/issues/23619)).
- `glob` works in `/btw` side turns without rejecting the intent argument ([#23542](https://github.com/can1357/oh-my-pi/issues/23542)).
- ACP clients now receive advisor notes and other custom messages live as `user_message_chunk` updates, and prompt responses wait for pending updates to arrive, with a bounded wait on cancellation ([#23515](https://github.com/can1357/oh-my-pi/issues/23515), [#21525](https://github.com/can1357/oh-my-pi/pull/21525) by [@Phoenix-](https://github.com/Phoenix-)).
- `/reload` picks up system prompt files (including CLI-specified files), skills, task agents, custom commands, plugins, and TUI MCP servers. It also reloads skills and custom commands in print mode.
- A malformed auto-discovered `SYSTEM_TEMPLATE.md` now warns and falls back to the bundled prompt. Startup reports an error if it cannot inspect a path passed to `--system-prompt` or `--append-system-prompt`, instead of treating the path as prompt text.
- User-level `~/.agents/` files and `~/.claude/skills` keep their user scope when `$HOME` is accessed through a symlink, so context-file settings and deduplication work correctly ([#23128](https://github.com/can1357/oh-my-pi/issues/23128)).
- If Anthropic server compaction loses its connection, omp moves on to the next configured compaction method instead of repeatedly retrying remote compaction ([#23377](https://github.com/can1357/oh-my-pi/issues/23377)).
- Free OpenCode Go models remain eligible in `retry.fallbackChains` during a long Go usage limit; only paid models are skipped ([#23359](https://github.com/can1357/oh-my-pi/issues/23359)).
- Edit headers copied from files, pages, or messages are treated as literal text rather than executed as edit operations.
- Browser and computer helpers treat page-supplied values as data rather than executable code.
- Opening URLs on Windows now safely handles typographic quotes when invoking PowerShell.
- MCP OAuth login now accepts only HTTP and HTTPS authorization URLs.
- `ask` dialogs wrap long preformatted lines instead of truncating them ([#23339](https://github.com/can1357/oh-my-pi/issues/23339)).
- The todo tool accepts JSON-encoded operations in its `op` argument ([#23332](https://github.com/can1357/oh-my-pi/pull/23332) by [@Jayvinz](https://github.com/Jayvinz)).
- `provider/*` globs match all models from that provider, including model IDs containing slashes ([#23334](https://github.com/can1357/oh-my-pi/pull/23334) by [@justdoGIT](https://github.com/justdoGIT)).
- Model discovery, including `/models`, endpoint probes, and local runtime metadata, now honors `PI_PROXY_<PROVIDER>` just like inference. The shared models.dev catalog still connects directly ([#23150](https://github.com/can1357/oh-my-pi/pull/23150) by [@Xytronix](https://github.com/Xytronix)).
- Vim Normal mode completion navigation works after reopening the menu with Tab ([#23141](https://github.com/can1357/oh-my-pi/pull/23141) by [@Yahiro025](https://github.com/Yahiro025)).
- Numbers in image, paste, and audio chip labels no longer trigger PR or issue suggestions ([#23155](https://github.com/can1357/oh-my-pi/issues/23155)).
- MCP calls preserve empty optional strings when the server schema explicitly accepts them; invalid placeholders are ignored rather than causing the call to fail ([#23198](https://github.com/can1357/oh-my-pi/pull/23198) by [@koeria](https://github.com/koeria)).
- Repeated empty `wait` calls now trigger the loop guard so agents do not wait indefinitely ([#23194](https://github.com/can1357/oh-my-pi/pull/23194) by [@daemonsysph](https://github.com/daemonsysph)).
- Fixed rejected Responses API cache refreshes and excess output during adaptive Claude replays ([#23347](https://github.com/can1357/oh-my-pi/pull/23347) by [@ryanskidmore](https://github.com/ryanskidmore)).
- Inline output from `bash` and `eval` now honors `tools.artifactSpillThreshold`, `tools.artifactTailBytes`, and `tools.artifactTailLines` ([#23172](https://github.com/can1357/oh-my-pi/issues/23172)).
- Switching to or resuming a session works when the same working directory is spelled differently through a symlink, including on repeated ACP `session/load` and `session/resume` calls ([#23311](https://github.com/can1357/oh-my-pi/issues/23311), [#23316](https://github.com/can1357/oh-my-pi/pull/23316) by [@koeria](https://github.com/koeria)).
- Simultaneous first starts of the auth broker or gateway now share one bearer token, preventing clients from being rejected with HTTP 401 ([#23062](https://github.com/can1357/oh-my-pi/pull/23062) by [@pasquale95](https://github.com/pasquale95)).
- The draft cursor stays visible and follows edits while tool approval is pending ([#22064](https://github.com/can1357/oh-my-pi/issues/22064), [#22115](https://github.com/can1357/oh-my-pi/pull/22115) by [@J4ck1e2000](https://github.com/J4ck1e2000)).
- Tool commands invoked from `bash` after `cd` no longer misinterpret path-like arguments, such as MCP’s `areaPath` or numeric options like `max_per_file`. MCP servers keep their own working directory; use absolute paths to reference files in the shell’s directory ([#22656](https://github.com/can1357/oh-my-pi/issues/22656), [#22738](https://github.com/can1357/oh-my-pi/pull/22738) by [@jefgen](https://github.com/jefgen)).
- `edit` consistently rejects remote URLs as add-file targets, and patch previews list actual file changes without mistaking context lines for headers ([#22852](https://github.com/can1357/oh-my-pi/pull/22852) by [@pasquale95](https://github.com/pasquale95)).
- Dialogs such as `/mcp add` and the Agent Hub transcript viewer remain responsive when an embedded list or field redraws ([#22844](https://github.com/can1357/oh-my-pi/pull/22844) by [@JustasMasiulis](https://github.com/JustasMasiulis)).
- Repeating a prompt now repairs a damaged history index that could prevent the prompt from being saved ([#22818](https://github.com/can1357/oh-my-pi/pull/22818) by [@metaphoric-dev](https://github.com/metaphoric-dev)).
- `learn` ignores blank optional `skill` values on lesson-only calls instead of failing or requesting write approval ([#22888](https://github.com/can1357/oh-my-pi/issues/22888)).
- Replies to `/skill:<name>` now stream below the skill card ([#22861](https://github.com/can1357/oh-my-pi/issues/22861)).

## [19.8.6] - 2026-12-20

### Fixed

- Images dropped to fit a provider's image count or size limit stay dropped for the rest of the session while that model's prompt cache stays warm, so pruning a result or removing an attachment no longer brings an old image back and rewrites the whole cached prompt.
- Snapcompact no longer switches an already-sent tool result between frames and text when an earlier image is pruned or a new one arrives, so the provider prompt cache stays warm until the session rewrites its prefix anyway

## [19.8.5] - 2026-12-20

### Added

- With `task.promptCacheFanout` on (off by default), subagents started together on OpenAI GPT-5.6+ write their shared system prompt to the prompt cache once and read it from there, instead of each paying to write it.
- `/live` calls now end after 10 minutes without speech or agent work, so a forgotten or muted call stops billing by the minute. Set `live.idleStopMinutes` to change the wait, or `0` to keep calls open ([#23409](https://github.com/can1357/oh-my-pi/pull/23409) by [@camjac251](https://github.com/camjac251)).
- `/live` calls end after 10 minutes without speech or agent work, so a forgotten or muted call stops billing by the minute; set `live.idleStopMinutes` to change the wait or `0` to keep calls open ([#23409](https://github.com/can1357/oh-my-pi/pull/23409) by [@camjac251](https://github.com/camjac251))
- `OMP_OTEL_JUDGMENT_ATTRIBUTES=1` makes exported traces readable by Judgment Labs: model calls carry cached and non-cached input separately plus omp's cost when it knows one, and every span carries the root session and user, so a run with subagents stays one Judgment session ([#23053](https://github.com/can1357/oh-my-pi/pull/23053) by [@arg3t](https://github.com/arg3t))
- `OMP_OTEL_USER_ID` stamps exported spans with who they belong to (`user.id`), so several people can share one tracing project ([#23053](https://github.com/can1357/oh-my-pi/pull/23053) by [@arg3t](https://github.com/arg3t))
- `modelOverrides` keys accept `*` wildcards (e.g. `codex/gpt-6*`), so one entry can cover a family of models; matching entries layer in file order under the model's exact key, merging nested settings field by field

### Changed

- The line that explains a stalled reply's request (waiting for a response, retrying, no data) now waits a minute instead of twenty seconds before it shows. Set `display.requestStatusDelaySeconds` to change the wait.
- The subagent tray and the Tape now list running and queued agents newest first. Rows still never move as agents work.
- Subagents never think harder than the agent that spawned them. The parent's current thinking level (its resolved level under `auto`) caps the child's `auto` turns, agent-definition and `:level` selections, `effort` hints and later effort changes, including after a revive. A parent thinking `off` spawns subagents with thinking off. A subagent model whose lowest effort is above the parent's runs at that lowest effort. A model you tag with a level (`^model:level`) keeps that level.

### Fixed

- Passing a URL from `browser.targets()` back as `target` now adopts that tab, not an earlier-listed tab whose longer URL contains it (e.g. `/docs/1` picked `/docs/10`) ([#23563](https://github.com/can1357/oh-my-pi/issues/23563)).
- Bash and other streamed tool output no longer reorders text when a multi-byte character lands on the edge of the retained head window ([#23559](https://github.com/can1357/oh-my-pi/issues/23559))
- `read` on a SQLite database now shows INTEGER values beyond 2^53 (e.g. 64-bit IDs) exactly instead of rounding adjacent IDs to the same number ([#23556](https://github.com/can1357/oh-my-pi/issues/23556))
- `lsp rename` no longer writes the new name onto stale lines of a file the language server had not opened when that file was edited outside OMP just before the rename ([#23553](https://github.com/can1357/oh-my-pi/issues/23553))
- `OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT` (and its `OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT` fallback) now truncates exported span attribute values; it was ignored before, so captured prompts and tool results could exceed a backend's span size limit ([#23053](https://github.com/can1357/oh-my-pi/pull/23053) by [@arg3t](https://github.com/arg3t))
- After you switch to a model with a different tokenizer (e.g. GPT to Claude), the context meter now shows the history as the new model counts it, instead of the previous model's count until the next reply. A switch that pushes the session past its compaction point no longer looks half-full right before compacting.
- Spotlight compaction now drops old thinking blocks before it compacts or elides any file reads. Before, it could keep reasoning that Spotlight ranked as relevant while dropping the files that reasoning led to.
- Importing `@oh-my-pi/pi-coding-agent` no longer overwrites `Buffer.prototype.toBase64` or fails the type-check with TS2345 in `session-move-notice.ts`, so programs that embed it build with Bun 1.5's `bun compile` ([#23507](https://github.com/can1357/oh-my-pi/issues/23507), [#23512](https://github.com/can1357/oh-my-pi/issues/23512)).
- `omp browser-relay chill` now always restarts the browser. A browser that does not quit within 15s is force-quit and its tabs are restored, instead of the command failing with "did not quit within 20s".
- In Tern, links in the `ask` card's option labels and descriptions are now clickable, both bare `http(s)://` and `tern://` URLs and Markdown links.
- In Tern, an SVG image in an `ask` form the model is still writing now draws on shape by shape as it grows, instead of blanking and redrawing from scratch on every update.
- In Tern, commenting on a plan under review no longer resets its scroll position when the Contents sidebar hides to make room for comments.
- `/restart`, and Tern restoring a session, no longer rerun the last turn with "Previous OMP process exited before completing the turn." when your last action was a `!` or `$` command such as `!omp update`.
- `-p --wait-async` no longer ends the run and cancels a backgrounded eval cell that is waiting with `wait()` on a subagent it started. A `wait` called from inside an eval cell or bash command no longer waits on that cell or command itself.
- Turns on Codex models such as GPT-6.3 Astra no longer fail with `undefined is not an object (evaluating 'r.thinking')` when the provider retries a request after an empty reasoning block while secret redaction is active ([#22707](https://github.com/can1357/oh-my-pi/issues/22707)).
- Auto-retry now retries the same model once when a gateway reports `upstream_stream_truncated` after the model streamed reasoning, instead of switching to the fallback chain on the first attempt ([#23487](https://github.com/can1357/oh-my-pi/issues/23487)).
- `/guided-goal`, `/goal`, a resumed goal and RPC goal mode now make the `goal` tool callable right away, even mid-conversation on a model whose prompt cache is warm. Before, the interview could not finish with `goal create` until the next context refresh ([#23504](https://github.com/can1357/oh-my-pi/issues/23504)).
- Cancelling a tool call while a shared language server is still starting no longer breaks that server for the rest of the session. Before, every later LSP call failed with the original "The operation was aborted." and `rename_file` moved files without rewriting their imports ([#23558](https://github.com/can1357/oh-my-pi/issues/23558)).

## [19.8.4] - 2026-12-19

### Changed

- Pastes over the new `paste.autoFileThreshold` setting (2000 lines by default; 0 disables) now save straight to a `local://` file instead of opening the large-paste menu.

### Fixed

- `edit` no longer adds stray blank lines when blank rows end a replacement, such as a blank row left before the next `@@:open` or `@@:find` header.
- In Tern, images the agent read no longer turn blurry when zoomed in the lightbox: the read gallery, its hover preview and the lightbox now show the file itself, an SVG as a drawing, instead of the model's downscaled copy.
- `bash` and `eval` no longer fail with `undefined is not an object (evaluating 'to.file')` when a call deletes more files of identical content than it recreates, e.g. a `mv` loop that also drops duplicates.

### Removed

- Removed omp Wrapped: the `/wrapped` command, `omp wrapped`, and the once-a-year startup offer to replay your year.

## [19.8.3] - 2026-12-19

### Breaking Changes

- `RpcClient.handoff` now takes an options object (`{ customInstructions?, local? }`). The Python SDK’s `handoff` now accepts keyword arguments only ([#23369](https://github.com/can1357/oh-my-pi/pull/23369) by [@pasquale95](https://github.com/pasquale95)).

### Added

- Editor extensions and other hosts can render native-style tool cards with the standalone `<omp-tool-view>` component shipped in `dist/tool-views.js` ([#23346](https://github.com/can1357/oh-my-pi/pull/23346) by [@pasquale95](https://github.com/pasquale95)).
- RPC clients can pass `local: true` to `handoff` to save a brief without calling a model or changing the session. The response returns its path as `savedPath` ([#23369](https://github.com/can1357/oh-my-pi/pull/23369) by [@pasquale95](https://github.com/pasquale95)).
- Use `/login subq` to sign in with a SubQ API key ([#21959](https://github.com/can1357/oh-my-pi/pull/21959) by [@pbondoer](https://github.com/pbondoer), [#22535](https://github.com/can1357/oh-my-pi/pull/22535) by [@abilliontokens](https://github.com/abilliontokens)).
- Agent Hub’s `/` filter now searches agent task summaries ([#23147](https://github.com/can1357/oh-my-pi/pull/23147) by [@Yahiro025](https://github.com/Yahiro025)).
- RPC `get_state` now exposes advisor settings and status (`advisorEnabled`, `advisors`), dictation availability (`dictationAvailable`), extended context (`extendedContextEnabled`), and whether computer use is loaded (`computerActive`). Advisor entries include a model when the advisor has an active runtime ([#23206](https://github.com/can1357/oh-my-pi/pull/23206) by [@pasquale95](https://github.com/pasquale95), [#23372](https://github.com/can1357/oh-my-pi/pull/23372) by [@pasquale95](https://github.com/pasquale95), [#22892](https://github.com/can1357/oh-my-pi/pull/22892) by [@pasquale95](https://github.com/pasquale95)).
- RPC hosts can control plan mode with `/plan on`, `/plan off`, or `/plan <task>`, read `planModeEnabled` from `get_state`, and approve plans through a prompt that names the plan file. ACP clients can also switch plan mode with `/plan` ([#23176](https://github.com/can1357/oh-my-pi/pull/23176) by [@pasquale95](https://github.com/pasquale95)).

### Changed

- Model and thinking-level changes take effect on the next message. Reselecting the current model or switching back before sending preserves OpenAI Responses continuity, the Codex connection, and inherited prompt caches in forked sessions. Returning to a model with a warm cache now reports it as warm and skips unnecessary compaction.
- Compaction, `find` ranking, and `omp spot` use Stencil Spotlight only when `spotlight.experiment.enabled` is on. Signing in to Stencil no longer enables Spotlight compaction by itself, and Spotlight-specific compaction options are hidden while the experiment is off.
- `providers.stencilDeltaTunnel` was renamed to `providers.deltaTunnel`, and existing values carry over. The setting now also lets `omp auth-gateway` providers using `transport: pi-native` upload only what changed since the previous request.
- Node hosts can now bundle `@oh-my-pi/pi-coding-agent/tiny/text` and `@oh-my-pi/pi-coding-agent/tools/html-form/data` without `bun:sqlite` or `bun:ffi`. `tiny/text` still requires a Node replacement for `Bun.stripANSI`, such as `node:util`’s `stripVTControlCharacters` ([#23299](https://github.com/can1357/oh-my-pi/pull/23299) by [@pasquale95](https://github.com/pasquale95)).
- RPC `btw` now follows `btw.inject` when the caller omits `inject` ([#23067](https://github.com/can1357/oh-my-pi/pull/23067) by [@pasquale95](https://github.com/pasquale95)).
- `/fast` and `set_fast_mode` only enable Fast when it changes requests for the active model. Models that always use Fast report it as active even when the toggle is off. RPC `get_state` exposes whether the toggle has an effect as `fastModeSupported`; Anthropic-compatible hosts support it when their compatibility settings mark them as first-party ([#23207](https://github.com/can1357/oh-my-pi/pull/23207) by [@pasquale95](https://github.com/pasquale95)).

### Fixed

- Spotlight excerpts from Markdown tables now show the requested rows with their table titles and column names instead of repeating headers.
- JSON mode now retries transient provider errors even after the response has started streaming text ([#22088](https://github.com/can1357/oh-my-pi/pull/22088) by [@abilliontokens](https://github.com/abilliontokens)).
- Long GPT-6.3 Astra sessions on Amazon Bedrock leave more room for output and can automatically compact after a context-limit validation error instead of repeating the same failed request ([#23407](https://github.com/can1357/oh-my-pi/issues/23407)).
- Edit commands copied into replacement text are now written literally rather than interpreted as additional edit operations, regardless of the model.
- Collaboration guests no longer run scheduled prompts, side questions, or continued or retried turns from the host’s session. Those turns stay with the host, so guest credentials aren’t sent to the host’s model endpoint.
- Browser and computer helpers now treat function-shaped page data as data, not executable code.
- File previews no longer execute terminal control sequences embedded in file content.
- Fixed unsafe handling of typographic quotes when opening URLs on Windows.
- MCP OAuth sign-in now accepts only HTTP and HTTPS authorization URLs.
- The browser relay now accepts connections only from extensions registered with omp.
- `ask` forms now wrap preformatted lines that are wider than the dialog instead of truncating them ([#23339](https://github.com/can1357/oh-my-pi/issues/23339)).
- The todo tool now accepts a JSON-encoded operation in its `op` argument ([#23332](https://github.com/can1357/oh-my-pi/pull/23332) by [@Jayvinz](https://github.com/Jayvinz)).
- `provider/*` now matches all models from the provider, including model IDs that contain slashes ([#23334](https://github.com/can1357/oh-my-pi/pull/23334) by [@justdoGIT](https://github.com/justdoGIT)).
- Model discovery now honors `PI_PROXY_<PROVIDER>` just like inference. The shared models.dev catalog still connects directly ([#23150](https://github.com/can1357/oh-my-pi/pull/23150) by [@Xytronix](https://github.com/Xytronix)).
- Reads from gitlab.com now use your GitLab environment token or `glab` login, enabling access to private projects, merge requests, issues, and READMEs, including in nested groups. This avoids unauthenticated rate limits, and slow or failed `glab` lookups no longer block reads ([#23281](https://github.com/can1357/oh-my-pi/pull/23281) by [@connect-kai](https://github.com/connect-kai)).
- Fixed completion menu navigation in Vim Normal mode after reopening autocomplete with Tab ([#23141](https://github.com/can1357/oh-my-pi/pull/23141) by [@Yahiro025](https://github.com/Yahiro025)).
- Numbers in image, paste, and audio chip labels no longer trigger pull request or issue suggestions ([#23155](https://github.com/can1357/oh-my-pi/issues/23155)).
- Text-only terminals now show a short `/copy` hint instead of raw SVG source when SVG rendering is enabled ([#23146](https://github.com/can1357/oh-my-pi/pull/23146) by [@Yahiro025](https://github.com/Yahiro025)).
- MCP tool calls now preserve optional empty strings when the server schema explicitly accepts them and discard invalid placeholders without aborting the call ([#23198](https://github.com/can1357/oh-my-pi/pull/23198) by [@koeria](https://github.com/koeria)).
- The tool-call loop guard now catches repeated empty `wait` calls so agents can recover instead of waiting indefinitely ([#23194](https://github.com/can1357/oh-my-pi/pull/23194) by [@daemonsysph](https://github.com/daemonsysph)).
- Fixed rejected OpenAI Responses cache refreshes and excess output when replaying adaptive Claude responses ([#23347](https://github.com/can1357/oh-my-pi/pull/23347) by [@ryanskidmore](https://github.com/ryanskidmore)).
- `bash` and `eval` now honor `tools.artifactSpillThreshold`, `tools.artifactTailBytes`, and `tools.artifactTailLines` for inline output ([#23172](https://github.com/can1357/oh-my-pi/issues/23172)).
- Sessions can now be switched or resumed through another path to the same directory without changing the active working directory or breaking subsequent ACP loads and resumes ([#23311](https://github.com/can1357/oh-my-pi/issues/23311), [#23316](https://github.com/can1357/oh-my-pi/pull/23316) by [@koeria](https://github.com/koeria)).
- Fixed startup authentication failures when auth broker or gateway instances are launched concurrently for the first time ([#23062](https://github.com/can1357/oh-my-pi/pull/23062) by [@pasquale95](https://github.com/pasquale95)).
- Python Eval’s `wait(handles, raise_errors=False)` now returns schema validation errors alongside the other handle results instead of aborting the entire call ([#23389](https://github.com/can1357/oh-my-pi/pull/23389) by [@eggpeat](https://github.com/eggpeat)).
- `local://` log links in `/tan` clones now resolve to the clone’s own output ([#23362](https://github.com/can1357/oh-my-pi/pull/23362) by [@eggpeat](https://github.com/eggpeat)).
- After a daemon reconnect, sessions no longer retain ownership of replaced services, block waiting on completed services, or unnecessarily keep persistent services leased ([#22845](https://github.com/can1357/oh-my-pi/pull/22845) by [@eggpeat](https://github.com/eggpeat)).
- Advisor reviews now honor configured thinking budgets and the Kimi API format, while retaining each model’s default budget when none is set ([#22842](https://github.com/can1357/oh-my-pi/pull/22842) by [@eggpeat](https://github.com/eggpeat)).
- `read` no longer treats new audio renders or changed video previews as duplicates just because their file metadata matches ([#22710](https://github.com/can1357/oh-my-pi/pull/22710) by [@korri123](https://github.com/korri123)).
- ACP and RPC `/todo done` and `/todo drop` with no argument mark every task completed or abandoned instead of leaving the list unchanged while reporting success, and a rejected `/todo` edit reports the error instead of claiming success ([#20680](https://github.com/can1357/oh-my-pi/pull/20680) by [@eggpeat](https://github.com/eggpeat))
- Fixed the token rate overlapping time to first token on usage rows in narrow Tern panes ([#22763](https://github.com/can1357/oh-my-pi/pull/22763) by [@eggpeat](https://github.com/eggpeat)).
- `/mcp enable` and `/mcp disable` no longer copy a discovered MCP server's definition into your config, and a server held off by `disabledServers` is no longer reported as already enabled ([#20079](https://github.com/can1357/oh-my-pi/pull/20079) by [@eggpeat](https://github.com/eggpeat))
- ACP steering requests sent while a background run streams before the client prompt has started its own run now wait for the client prompt's run instead of being injected into the background run, where their answer never reached the client ([#19316](https://github.com/can1357/oh-my-pi/pull/19316) by [@eggpeat](https://github.com/eggpeat))
- Reopening or switching to a session whose only thinking level came from a temporary retry fallback now uses the configured default thinking level instead of the fallback's ([#19394](https://github.com/can1357/oh-my-pi/pull/19394) by [@eggpeat](https://github.com/eggpeat))
- Spotlight's compacted view of a fixed-width ASCII table keeps an empty cell in its column instead of shifting later values left ([#22433](https://github.com/can1357/oh-my-pi/pull/22433) by [@eggpeat](https://github.com/eggpeat))
- Fixed the SDK examples and README quick reference so they work with the published package APIs ([#19192](https://github.com/can1357/oh-my-pi/pull/19192) by [@eggpeat](https://github.com/eggpeat))

### Removed

- Removed the Factory Droid provider (`factory-droid`), its `/login factory-droid` sign-in, and its credit-rate badges from the model picker ([#23382](https://github.com/can1357/oh-my-pi/pull/23382) by [@Xytronix](https://github.com/Xytronix)).

## [19.8.2] - 2026-12-18

### Added

- Added `tools.textToolCalls` (on by default). Turn it off to prevent model-generated text from running as tool calls, including text calls from DeepSeek, Kimi K2, and Qwen on Ollama, in-band calls via `tools.format`, and inline edit recovery. These calls are reported as failed without running. When enabled, recovery may still mistake quoted content for an intended call.
- Set `steeringTarget` to `aside` to get immediate answers in the agent’s voice without interrupting its work. Requests that require action are forwarded as steering messages, and any unanswered messages are passed to the agent unchanged when it finishes.
- `/btw` can use read-only `read`, `grep`, and `glob` tools when the conversation doesn’t contain the answer, without changing the main agent’s files or state.
- `/live` voice calls now support Stencil Cloud, billed to your omp pass, without an OpenAI Codex login. Set `live.provider` to `codex` or `stencil` to choose a service, or keep the default `auto` to use Codex when signed in and Stencil Cloud otherwise. On Stencil Cloud, the assistant’s turn ends after a short silence even if you don’t speak.

### Changed

- Steering messages from `/btw`, including those sent via `app.btw.inject`, now appear in the transcript as `btw → main` rather than as your own messages.
- MCP servers above `mcp.namespaceThreshold` (12 tools by default) now expose a single `mcp-<server>` Bash command with subcommands and a server namespace in eval, instead of one command per tool. Tools are grouped by name prefix, with documentation available on demand.

### Fixed

- Spotlight no longer sends dummy ranking requests to check access or warm up. If Stencil Cloud rejects a ranking request because your omp pass is missing, you’re out of credit, or your plan is past due, Spotlight shows the reason once and pauses requests for a few hours.
- Fixed unintended edits when a model quotes an edit payload from a file, webpage, or message. Inline edit recovery (`edit.recoverInlineEdits`) now runs only for models that emit tool calls as text and is disabled when `tools.textToolCalls` is off.

## [19.8.1] - 2026-12-18

### Changed

- Model pickers show the list price of models a plan includes (the omp pass) struck through, marked "(included)"

### Fixed

- Stopping the text prediction unit (`omp ps stop`, or its 15-minute idle stop) now frees its completion engines; previously each restart loaded another engine (about 500 MB for SmolLM) into the background process without releasing the old one.
- Pressing Tab with text selected in the composer no longer replaces your selection with the end of a suggestion ([#23301](https://github.com/can1357/oh-my-pi/pull/23301) by [@wolfiesch](https://github.com/wolfiesch))
- A tool approval or question that arrives while a full-screen report such as `/context` is open no longer takes the keys from it; Esc closes the page, then the prompt gets the keys ([#23280](https://github.com/can1357/oh-my-pi/pull/23280) by [@koeria](https://github.com/koeria)).
- The browser relay no longer brings Chrome (or Brave) in front of your app when omp brings a tab forward (`Page.bringToFront`, `Target.activateTarget`): the tab is selected in its window without focusing it ([#23227](https://github.com/can1357/oh-my-pi/pull/23227) by [@koeria](https://github.com/koeria)).
- Editors using the bundled MCP schema now accept server names with colons or single internal spaces ([#23284](https://github.com/can1357/oh-my-pi/pull/23284) by [@callmejie6](https://github.com/callmejie6)).
- Background `task` subagents now show their short generated label in the task call's rows, as foreground subagents already do, instead of their full assignment ([#23272](https://github.com/can1357/oh-my-pi/pull/23272) by [@connect-kai](https://github.com/connect-kai)).
- Fullscreen extension views in the terminal keep keyboard focus until closed, then hand it to any waiting question or approval ([#23258](https://github.com/can1357/oh-my-pi/issues/23258), [#23273](https://github.com/can1357/oh-my-pi/pull/23273) by [@J4ck1e2000](https://github.com/J4ck1e2000)).
- Extension widgets with invalid content, or a factory that throws, now show a warning instead of crashing the session ([#23289](https://github.com/can1357/oh-my-pi/issues/23289), [#23296](https://github.com/can1357/oh-my-pi/pull/23296) by [@azharpratama](https://github.com/azharpratama)).
- Keys typed ahead of a large or native paste no longer stall Send, and a native paste now places what the clipboard held when you pasted rather than something copied afterwards ([#23218](https://github.com/can1357/oh-my-pi/pull/23218) by [@Xytronix](https://github.com/Xytronix)).
- `commit.draft()` now selects files that `lsp.formatOnWrite` formatted when several `edit`/`write` calls in one message were batched, instead of holding them for review as rewritten by an unrecorded change ([#23250](https://github.com/can1357/oh-my-pi/issues/23250)).
- OpenRouter web searches now respect provider ordering and restrictions (`compat.openRouterRouting`, `@provider` pins, and `compat.extraBody.provider` overrides) and are attributed to omp on OpenRouter ([#23220](https://github.com/can1357/oh-my-pi/pull/23220) by [@stevenwhitlow](https://github.com/stevenwhitlow))
- Eval `commit()` offers the deletion of files behind a symlinked directory, such as the old side of a `git mv` replaced by a link, and refuses a selection that would put a file and a directory at the same path instead of writing a tree `git fsck` and remotes reject ([#23214](https://github.com/can1357/oh-my-pi/issues/23214))

## [19.8.0] - 2026-12-17

### Added

- Attach WAV or MP3 audio to prompts for GPT-6.3 Astra on the omp pass. Run `omp models` to see which models accept audio.
- omp pass sessions now send only what changed after the first request, reducing upload size on later turns. Sessions fall back to HTTP if the server declines the WebSocket connection. Set `providers.stencilDeltaTunnel` to `false` to disable this behavior.
- Export omp Wrapped cards as an animated GIF. Press `s` to star cards, then `g` to save the starred cards (or the current card if none are starred) as `omp-wrapped-<year>.gif` in Downloads. The GIF omits prompts, session titles, and MCP and other non-omp tool names, and replaces project names with labels such as Project A ([#23257](https://github.com/can1357/oh-my-pi/pull/23257) by [@wolfiesch](https://github.com/wolfiesch)).
- When you're signed in to Stencil without a Parallel key, `web_search` uses Stencil Cloud's Parallel key and bills searches to your Stencil account. Results are still labeled Parallel. Without Stencil Cloud access, searches continue to use Parallel's public MCP.

### Changed

- Set `STENCIL_CLOUD_URL` to use a different Stencil Cloud deployment for Spotlight, Stencil web search, and omp pass models. Set `STENCIL_SEARCH_URL` to override only the search endpoint. Stencil Cloud web search now honors the configured endpoint.
- Spotlight `:raw` reads now preserve text verbatim. For multiline reads over roughly 12,000 characters, Spotlight shows the opening lines verbatim and tells you which line range to read next instead of trimming by relevance.
- The downloaded Chrome for Testing now follows the current Chrome Stable release instead of the version pinned at omp's release. Newer releases (checked twice a day) download in the background, resume across sessions, and are used from the next session; outdated copies are deleted once no browser runs them.

### Fixed

- Fixed session freezes during large file rewrites in `commit.draft()` and other selective-commit calls. Edit auto-repair now also leaves a syntax warning instead of freezing when an edit rewrites most of a large file and introduces a syntax error.
- Fixed malformed `edit` calls from GPT models on OpenAI and Codex. If a header follows `@@:find`, `@@:before`, or `@@:after` without the required content, the call now reports which rows are missing rather than treating the header as edit content.
- Fixed Spotlight incorrectly hiding files as already seen when the agent read or printed them after writing them.
- Fixed `completion()` failing on the `smol` or `slow` tier without a `modelRoles` entry when the role's preferred default model is unavailable. It now uses the next available model in the role's default list.

## [19.7.1] - 2026-12-17

### Breaking Changes

- Replace `/reload-plugins` with `/reload keep` to reload the same sources without invalidating the prompt cache.
- Import `splitBtwInject` and `BtwInjectParts` from `@oh-my-pi/pi-coding-agent/session/btw-inject` instead of `@oh-my-pi/pi-coding-agent/session/btw-history-model`. RPC hosts can bundle the new module without native or Bun-only dependencies ([#22962](https://github.com/can1357/oh-my-pi/pull/22962) by [@pasquale95](https://github.com/pasquale95)).

### Added

- Click a Tern composer attachment to edit text in place or open it in an editor, annotate images, or play audio and video.
- Review your year in omp with omp Wrapped, a card-by-card recap with a soundtrack. omp offers it once at startup during the December 1–January 15 window; `/wrapped [year]` and `omp wrapped [year]` open it anytime.
- RPC tool approval requests include `toolCallId` and, for calls from Eval or a `bash` tool command, `parentToolCallId`, so hosts can display each approval on the call it controls ([#22870](https://github.com/can1357/oh-my-pi/pull/22870) by [@pasquale95](https://github.com/pasquale95)).
- Use `xiaomi-tts` models such as Xiaomi MiMo TTS with `tts` and cloud speech vocalization ([#22940](https://github.com/can1357/oh-my-pi/pull/22940) by [@Golden0Voyager](https://github.com/Golden0Voyager)).
- Batch background `task` results into one follow-up with `wake: "all"`, set for the whole call or per item. Results wait briefly for one another without letting a slow agent hold up the rest ([#21446](https://github.com/can1357/oh-my-pi/pull/21446) by [@Xytronix](https://github.com/Xytronix)).
- Set `providers.antigravity-cli.conversationSweep: false` in the config file to keep Antigravity CLI conversations beyond the default 14 idle days.
- On Linux, the agent's workstation context now reports container memory and CPU limits when they are lower than the host's available resources.

### Changed

- `/refresh` is now `/reload`, with `/refresh` retained as an alias. Reload updates system prompt files (including those supplied on the command line), skills, task agents, custom commands, plugins, and TUI MCP servers. It also updates skills and custom commands in print mode. Run `/reload` from a subagent's view, or use `/reload tree` to include all live descendant subagents. The completion message tells you when context changes are held back to preserve the prompt cache.

### Fixed

- History search (Ctrl+R) no longer lags while you type in a large history: results update once you pause, and the sheet keeps its height as the matches narrow.
- Fixed the browser relay cursor lagging during drags and showing “Dragging” after a drag was canceled ([#22967](https://github.com/can1357/oh-my-pi/pull/22967) by [@will-bogusz](https://github.com/will-bogusz)).
- Spawning an `m<N>` agent for a model tagged with `^` no longer silently falls back to the session model when the requested model is unavailable. The error names the model and tells you which `/login` to run if sign-in has expired.
- Fixed Tern push-to-talk so holding Space doesn't type repeated spaces during transcription and rapid taps don't start dictation.
- Clarified in the Eval tool description that images returned by nested tool calls attach automatically, without being printed ([#23189](https://github.com/can1357/oh-my-pi/pull/23189) by [@alphastorm](https://github.com/alphastorm)).
- `read` now renders PDF pages as images without external tools for supported documents, including on Linux arm64 and in minimal containers. It still tries external renderers when needed and reports the document's page count for out-of-range requests. When Chromium is needed but missing, `read` and the browser explain what to install and detect it once installed without restarting omp.
- Snapcompact now works on systems without installed fonts, including minimal Linux containers.
- On Linux, omp gives its Bash commands, Eval kernels, and debug adapters higher priority for termination under memory pressure, reducing the risk of losing the session.
- Daemon upgrades can proceed with sessions open and no longer stall when an omp process is suspended or stops responding. `/new`, `/fork`, and `/wt` can open sessions during a restart, and existing sessions keep saving without losing ownership or allowing another process to write to the same session if the daemon disconnects or stops responding. The daemon log explains when an upgrade must wait ([#23152](https://github.com/can1357/oh-my-pi/issues/23152), [#22857](https://github.com/can1357/oh-my-pi/issues/22857), [#22868](https://github.com/can1357/oh-my-pi/issues/22868)).
- Repeated repair failures no longer make the session persistence warning grow ([#22866](https://github.com/can1357/oh-my-pi/issues/22866)).
- A malformed discovered `SYSTEM_TEMPLATE.md` now triggers a warning and falls back to the bundled prompt. If omp cannot inspect a path passed to `--system-prompt` or `--append-system-prompt`, startup fails instead of treating the path as prompt text.
- `read` now honors `?q=` JSON selectors for `git://show` and other internal file URLs such as `skill://`. Bash `ls` can now list `git://show` directories ([#23187](https://github.com/can1357/oh-my-pi/pull/23187) by [@alphastorm](https://github.com/alphastorm)).
- An Eval cell ending in a commit draft operation now prints the output once, or not at all when `silent` is set ([#23188](https://github.com/can1357/oh-my-pi/pull/23188) by [@alphastorm](https://github.com/alphastorm)).
- Reduced memory use in long sessions after compaction ([#23077](https://github.com/can1357/oh-my-pi/pull/23077) by [@wolfiesch](https://github.com/wolfiesch)).
- Large rich-text pastes with images now prompt once for all the text. Attaching the text as a local file keeps every message and marks image positions, while the actual images attach separately and unloaded placeholders are skipped ([#22490](https://github.com/can1357/oh-my-pi/pull/22490) by [@Xytronix](https://github.com/Xytronix)).
- Long pastes beginning with `!` or `$ ` are now sent as messages instead of being executed as shell or Python commands ([#23149](https://github.com/can1357/oh-my-pi/pull/23149) by [@Xytronix](https://github.com/Xytronix)).
- In Tern, prompts that arrive while a sheet is open no longer steal keyboard input. Esc closes the sheet before the prompt takes focus.
- OpenAI-compatible endpoints now receive the configured `maxTokens` from `models.yml` or `modelOverrides` without a silent 64,000-token cap ([#23190](https://github.com/can1357/oh-my-pi/issues/23190)).
- With `--no-session`, messages to `agent://<id>` can wake parked subagents. In Eval, `write()` now throws when a tool write fails, including when a message cannot be delivered to a subagent.
- Composer chips survive prompt rewrites by custom slash commands, slash-command files, and prompt templates, including in steered and queued messages. Model chips retain the exact model selected.
- Model mentions now resolve next to closing punctuation, and URI mentions such as `agent://` and `git://` exclude unmatched trailing brackets or quotes.
- Composer predictions, `/btw`, recaps, handoff, and auto-learn now reuse the conversation's prompt cache in Persistent mode without inheriting its deadline, even when extensions rewrite context. Side requests honor the conversation's thinking budgets, Kimi API format, and sampling settings. Handoff keeps the active system prompt and reasoning effort, and auto-learn preserves mid-session reasoning effort changes on GPT-6 Codex. With External Thinking enabled, side requests and native compaction keep native reasoning disabled; native compaction also respects conversation reasoning effort and configured thinking budgets ([#22767](https://github.com/can1357/oh-my-pi/issues/22767)).
- In Persistent mode, `/fork`, cut forks, and `/tan` clones preserve the conversation's request settings so their first request can reuse its prompt cache.
- Todo replanning no longer replaces a session title with an example copied from the title-generation prompt.

## [19.7.0] - 2026-12-15

### Breaking Changes

- Removed `provider.appendOnlyContext`. Stable prompt and tool definitions are now the default, and obsolete values are discarded on load.
- The `edit` tool rejects unknown `@@:` headers, including the former `@@:begin` and `@@:end` markers. Escape literal headers with `\`. An `@@:open` patch may end with `*** End Patch`.

### Added

- `/live` picks up the recent conversation when started mid-session and lets you keep talking while the agent works. It acknowledges new requests immediately, speaks results as they arrive, and saves the voice transcript and reported billable duration with the session, including an estimated Codex budget equivalent where available.
- `/live` adds microphone and speaker pickers (`i`/`o`) for local devices or remote Tern viewers. Remote calls default to the initiating viewer’s audio. Configure devices with `live.inputDevice` and `live.outputDevice`, and toggle audio processing with `live.echoCancellation`, `live.noiseSuppression`, and `live.autoGain`.
- Tern lets you edit pasted text directly from its composer chip or inline label. Replies render code-formatted commit hashes as commit chips.
- `providers.geminiStreamToolArguments` enables incremental tool-call arguments for Gemini 3+ on Vertex AI and Google AI Ultra. It is off by default because long arguments are more likely to produce malformed calls.
- `images.evictionStep` controls how many images are dropped when a conversation exceeds the provider’s limit. It defaults to 25% of the limit; `0` drops only the excess but breaks the prompt cache with every new image once the limit is reached.
- Computer use displays a separate animated cursor on macOS, Windows, and composited X11. It is excluded from screenshots and can be disabled with `computer.agentCursor`.
- Computer use can display animated, click-through annotations over a window without screen capture or control permission. `win.presentCanvas()` reports the canvas, display status, and duration in JavaScript and Python; overlays default to 60 seconds and support batched drawing.
- Computer use adds window-scoped capture and live frame sampling (`win.captureScoped()`, `win.frames()`), foreground gestures, and field-level pasting (`win.paste()`) with confirmation of the target or action. It can also read a confirmed remote-viewer window without sending input.
- `win.axDelta()` reports accessibility changes since the last read. On macOS, accessibility reads include link and file destinations, and page navigation appears as a changed web area.
- `computer.systemAudio.record()` records system output in real time, preserving silence, and saves only to a new `.wav` file you name after you approve each recording. `computer.features()` reports platform support, and `tools.approval` can deny individual operations without prompting.
- Tern’s `/btw` notes support Follow up and Steer with this; right-click to copy the conversation.
- `@` file-path completion now works in ask forms, notes, and other dialog editors.
- Inline images redraw faster in kitty and Ghostty when the terminal can read local image files. This is disabled over SSH or in terminal multiplexers and can be turned off with `PI_NO_KITTY_FILES=1`.
- Tern’s interactive Console can be minimized while it runs, reopened from Background jobs, or force-stopped from its context menu. Customize the composer bar’s items and order with `composer.bar`; active plans, goals, and loops stay visible on narrow layouts.
- `glob` supports `!` exclusion patterns like `grep` and skips excluded directories.
- Extensions can assign icons to select options and use `ctx.ui.searchSelect` for searchable, paginated choices, with a dialog fallback over RPC and ACP.

### Changed

- `/live` uses your ChatGPT account voice unless `live.voice` specifies a name or ID. Unavailable voices are reported immediately with available options. The `live_start` and `live_connect` RPC results include `voice` only when a voice was selected.
- `/live` speaks more naturally and asks the agent’s questions one at a time. The transcript distinguishes your speech, voice replies, and delegated requests.
- Mid-session prompt and tool changes normally wait for the next context refresh while the prompt cache is warm. Run `/refresh` to apply pending settings, skills, tools, MCP, or instruction-file changes immediately at the cost of one cache break, or enable `context.applyToolChangesImmediately` for tool and MCP changes. `/refresh` is a no-op when current, and `/reload-plugins` no longer forces a refresh. Security and privacy changes, and changes on models with non-expiring prompt caches such as ChatGPT sign-in, still apply immediately.
- Rewind leaves the previous path available in `/tree` instead of showing an Undo toast. Searching `/tree` for Spotlight also finds entries labeled “Spotlit.”
- Closing a `/debug` viewer returns directly to the session. The debug menu identifies tools with icons and opens above the composer in Tern.
- Large sets of file previews from one bash run or eval cell share an expandable summary with per-file line counts. In Tern, streaming edit diffs stay inline until complete.
- Tern shows queued and steering messages above active work, with one Edit action. Background jobs use scrollable tabs with command and output together and a cancel button on running jobs.
- Consecutive `wait` calls share one card and timer. Tern marks waits that timed out without new output without opening an idle note.
- Agent and job chips now require explicit `agent://<id>` or `proc://<id>` references; ordinary words matching their names stay plain text.
- Checking Codex reset credits reuses the latest cached usage snapshot.
- Mention pickers and chips more clearly identify integrations, Computer use, and Browser use. Terminal category tabs are visually separated from search results.
- Bash tool calls display nested tool commands compactly under Output, without empty-output placeholders. Tern also highlights shell flags, paths, strings, and numbers.
- Tern’s prompts, selectors, and tool approvals open above the composer so your draft stays accessible. Use Enter to select and Esc to dismiss menus. Approvals show the command and expand only when there is more to see. Confirmations you trigger no longer send waiting notifications.
- Pasted secrets use one masked confirmation. Enter keeps the secret hidden for the session, entering a name saves it as `@s:<name>`, Down marks it as not a secret, and Esc pastes it as ordinary text.
- Queued compaction appears at its target on the context line. Cancel it with Backspace at the start of the draft or by clicking the marker in Tern.
- The terminal status line identifies the current draft mode, including bash, Python, `/btw`, and tangents.
- The Agent Hub and Tern agent tray show a model switch immediately, with the previous model noted until the agent replies.
- `edit` fuzzy matching tolerates only whitespace and punctuation differences and reports approximate matches. It prefers whole lines at the requested indentation, flags partial-line replacements, and reports partially applied edits as errors while preserving the applied diff.
- `lsp` uses a language server rooted in the file’s linked worktree or ovnfs checkout when it belongs to the session repository.
- When filename scoring runs out of time, `find` prioritizes verification. Concurrent searches share a session-wide limit of 16 judge requests.
- Agents see runnable MCP command names in their instructions. Bash clearly rejects `o2ctl` and tool commands in `name` services and `pty` commands.
- `history://` and `session://` support a default `detail` level with per-kind overrides, such as `brief,user:full`.
- URL reads no longer follow delayed redirects to another host and only use `llms.txt` from the page’s own directory. Results explain when a redirect, linked document, or URL containing the original line selector was used.
- Ask forms support multiline notes on any answer, selected or not. In Tern, notes open beneath their answer, and Other answers can be typed directly in their row.
- Model pickers, account screens, and usage reports show friendly provider names. The terminal `/switch` picker searches model names and IDs and shows the selected model’s exact `provider/id`.
- Long sessions fork faster through `/fork`, `--fork`, and Tern, and resume faster in the terminal, especially on Windows.
- The `/review` and `/annotate code-review` pickers search all open pull and merge requests as you type, support loading more results, and open a request directly from its number or URL ([#22760](https://github.com/can1357/oh-my-pi/issues/22760)).

### Fixed

- `/live` no longer sends completion notifications for every delegated turn. Short spoken answers carry their question context, and playback is smoother on unstable connections without noise from empty audio packets.
- On macOS, a blocked microphone no longer freezes `/live` or dictation. Calls and dictation can still be canceled ([#23002](https://github.com/can1357/oh-my-pi/pull/23002) by [@brymko](https://github.com/brymko)).
- ACP replay hides internal reminders, prompt responses wait for pending updates with a bounded wait on cancellation, and ordinary tool approvals appear as permission cards linked to their calls. `write` reports the file size after client-side formatting ([#23047](https://github.com/can1357/oh-my-pi/issues/23047), [#21525](https://github.com/can1357/oh-my-pi/pull/21525) by [@Phoenix-](https://github.com/Phoenix-), [#21473](https://github.com/can1357/oh-my-pi/pull/21473) by [@Phoenix-](https://github.com/Phoenix-)).
- Switching back from a subagent no longer repeats the Google AI Ultra plan notice. Slash commands and context or cache reports in a focused subagent view now show that agent’s own panels.
- Tern previews SVG drawings in the gallery and on hover, even when read as source text.
- Reduced avoidable prompt-cache breaks from late tool results, workpool workers moving between active and idle batches, and switches back to models with cached images.
- Tern’s over-composer pickers dismiss correctly when you return to the draft, and the draft cursor stays visible and follows edits during tool approval ([#22064](https://github.com/can1357/oh-my-pi/issues/22064), [#22115](https://github.com/can1357/oh-my-pi/pull/22115) by [@J4ck1e2000](https://github.com/J4ck1e2000)).
- `@` completion no longer lists running sessions twice. Restore, anonymized dumps, and `history://` no longer misidentify `changes.jsonl` as a subagent ([#22953](https://github.com/can1357/oh-my-pi/issues/22953)).
- Composer and transcript layout no longer jumps unnecessarily when attachments, panels, or todos appear or disappear. Turn metrics sit under the answer, and mention pickers use the full width.
- Computer-use window selectors accept regular expressions in JavaScript and Python. Window lookups distinguish closed windows, apps without windows, and apps that are not running.
- On macOS, computer use clicks the intended control rather than an overlapping element, scrolls eligible offscreen controls into view, and reads accessibility data more reliably in busy apps and large windows. Reads after input give the UI time to settle, and incomplete searches are flagged.
- Computer-use errors explain failed background input and takeover attempts, indicate whether input may have been sent, and suggest next steps after user intervention. Timed-out waits identify the condition and elapsed time.
- `computer.run` recognizes `computer` as well as `desktop`, and key chords accept named punctuation and suggest close matches for unknown keys. Browser popup notices no longer suggest unavailable computer helpers.
- MCP and other tool commands work after `cd` in bash even when an argument’s name looks like a path but it is not a local file path. For MCP servers, pass absolute local paths when needed; shell `cd` does not change the server’s working directory ([#22656](https://github.com/can1357/oh-my-pi/issues/22656), [#22738](https://github.com/can1357/oh-my-pi/pull/22738) by [@jefgen](https://github.com/jefgen)).
- `omp plugin doctor --fix` restores missing user-level marketplace links from cache without deleting plugin settings ([#22873](https://github.com/can1357/oh-my-pi/pull/22873) by [@materemias](https://github.com/materemias)).
- `edit` rejects remote URLs in Add File patches consistently. Patch previews identify the actual target files, including in indented or heredoc-wrapped patches ([#22852](https://github.com/can1357/oh-my-pi/pull/22852) by [@pasquale95](https://github.com/pasquale95)).
- Dialogs such as `/mcp add` and the Agent Hub transcript viewer retain keyboard focus when their contents redraw ([#22844](https://github.com/can1357/oh-my-pi/pull/22844) by [@JustasMasiulis](https://github.com/JustasMasiulis)).
- Repeating a prompt repairs a damaged history index that could prevent the prompt from being saved ([#22818](https://github.com/can1357/oh-my-pi/pull/22818) by [@metaphoric-dev](https://github.com/metaphoric-dev)).
- An image originally sent inline switches to its uploaded reference when necessary to stay within the provider’s inline size limit, instead of evicting an older image.
- Tern no longer duplicates shake or Spotlight compaction results. Job hover text and wait consoles show the full command or pipeline.
- Package names resembling credentials are no longer incorrectly detected as secrets.
- `/add-dir` accepts escaped paths copied from Finder or a shell.
- Expanded Learn calls show the saved lesson, and long ask-form notes wrap within their boxes.
- Usage-limit retries show a live reset countdown.
- `todo append` treats an empty phase like an omitted phase and uses the active phase.
- `wait` shows deadlines for background bash commands with a timeout and prints the job’s output before the command continues.
- `glob` and `grep` path filters match empty alternatives in brace patterns.
- `lsp` finds manifests created after startup or above the working directory, and `lsp reload *` discovers language servers added to PATH after startup.
- `read` handles URL line ranges and `:raw` without sending them as part of the URL and reports HTTP status for failed or empty responses. It extracts text from PDFs and Office documents served without clear file extensions and returns the actual patch for GitHub PR `.diff` and `.patch` URLs.
- `history://` and `session://` include turns from before compaction, and agent progress no longer links to unreachable transcripts in other instances.
- Eval’s `sh()` can run `o2ctl`. Background bash jobs retain access to tool commands and internal URL paths after the launching call returns, and report when a command cannot run because it needs approval.
- `find` reports slow judge requests as timeouts and temporarily skips routes that do not serve the requested model.
- `edit` handles diff-style prefixes and literal ellipses, preserves line boundaries on fuzzy matches, and prevents overlapping hunks from matching text inserted by earlier hunks in the same call. Missing `@@:rep` blocks produce a clear error.
- Model presets stay isolated across running instances and SDK sessions and restore correctly after retries or failed turns. SDK overlays with their own preset no longer inherit unspecified roles from the parent preset ([#22741](https://github.com/can1357/oh-my-pi/pull/22741) by [@JustasMasiulis](https://github.com/JustasMasiulis)).
- Session-only `cfg://modelRoles` approvals apply only to changed roles. Saving preset-controlled roles or `defaultThinkingLevel` through `cfg://…/save` identifies the result as an unsaved preset edit and directs you to `/modelpreset save`.
- Binary bash output no longer produces spurious image attachments ([#22744](https://github.com/can1357/oh-my-pi/issues/22744)).
- `/precise` checks for changes to sessions, services, user data, and version history before acting on a predicted follow-up.
- A `/tan` transcript no longer ends with a duplicate card for the tangent itself.

### Removed

- Removed redundant status messages for session creation and resume, navigation, retries, queued sends, cancellations, and other actions already visible in the UI. `/loop`, `/vibe`, and `/precise` now simply confirm that the mode is enabled. Provider and model information for stalled requests remains available in expanded details.

## [19.6.1] - 2026-12-14

### Breaking Changes

- `/modelpreset switch` now sets `modelPreset`, the default preset for new sessions, instead of rewriting `modelRoles`. Sessions remember their preset by name, so saved preset edits apply when they resume. Presets override only the roles they specify: omitted roles fall back to `modelRoles`, `null` unsets a role, and `--config` takes precedence. Changes to preset-controlled roles or `defaultThinkingLevel` stay local to the session until you run `/modelpreset save`; config saves report these as unsaved preset edits, and resuming, forking, or rewinding warns about them ([#22741](https://github.com/can1357/oh-my-pi/pull/22741) by [@JustasMasiulis](https://github.com/JustasMasiulis)).

### Added

- Use `/modelpreset clear` or choose “no preset” in the picker to return to the configured role models and start new sessions without a preset ([#22741](https://github.com/can1357/oh-my-pi/pull/22741) by [@JustasMasiulis](https://github.com/JustasMasiulis)).
- Replies now support callouts, collapsible details, tabs, columns, card grids, timelines, stat tiles, and trees. Inference markers stand out, file-and-line references are clickable, and diff blocks highlight changes line by line.
- `/precise` now follows up on suspected anomalies with measurements or diagnosis, checking whether a proposed action would affect running sessions, services, user data, or version history before proceeding.
- Click a pasted-text label in a sent Tern message to open the full text in the editor.
- Enable `wait.watchdog: true` to interrupt long waits when a background job or subagent goes quiet, no update reaches you, or completed results are waiting to be processed.
- Extensions can use `ctx.ui.searchSelect` to fetch options as users type and page through results. The `searchSelect` helper falls back to dialogs on RPC and ACP.

### Changed

- Subagents now edit a shared working tree. The main agent acts on each result as it arrives and builds and validates once per wave instead of having each subagent build separately.
- File moves and renames from Bash commands or eval cells now appear as a single move rather than a deletion and a write.
- Consecutive waits interrupted by background job output now appear in one card with all reported lines and the total wait time.
- Long sessions fork faster through `/fork`, `--fork`, and Tern. Resuming long sessions in the terminal is also faster, especially on Windows.
- The pull and merge request picker in `/review` and `/annotate code-review` now searches all open requests as you type, lets you load more results, and opens request numbers or pasted links directly ([#22760](https://github.com/can1357/oh-my-pi/issues/22760)).

### Fixed

- Old Homebrew kegs on macOS are now cleaned up during updates when `lsof` only reports stat warnings for other mounts, such as an unreachable Time Machine share, instead of being kept because of those unrelated warnings
- A keg is still kept when `lsof` warns about the mount that actually holds it
- SVG images embedded in replies stay sharp when zoomed in Tern.
- `/clear` now prevents earlier history from resurfacing during exit recovery, manual retries, or checkpoint restoration ([#22812](https://github.com/can1357/oh-my-pi/pull/22812) by [@JustasMasiulis](https://github.com/JustasMasiulis)).
- Tern stays responsive as transcripts grow, including while tool output streams.
- Forking or navigating into a batch of tool calls now uses the active branch’s recorded results without pulling in answers from sibling branches. Outside the active branch, it uses the newest answer ([#22813](https://github.com/can1357/oh-my-pi/pull/22813) by [@JustasMasiulis](https://github.com/JustasMasiulis)).
- Rewinding or branching a prompt now restores its original attachment sources in the draft without carrying over old notices. `/tree` summaries include the rewound prompt, even at the root, and `history://` cutoffs keep attachment notices with their originating prompt ([#22814](https://github.com/can1357/oh-my-pi/pull/22814) by [@JustasMasiulis](https://github.com/JustasMasiulis)).
- Messages queued after a model switch now use the compaction shown in the composer before sending. Over-limit requests no longer attempt server-side compaction or retry with inlined images before compaction can recover.
- Approving a session-only `cfg://modelRoles` change no longer approves untouched roles assigned by project config or a project-defined preset.
- SDK sessions created without explicit settings no longer share preset changes. An SDK settings overlay bound to its own preset no longer inherits omitted roles from its parent session’s preset.
- Binary output from Bash commands no longer produces spurious image attachments ([#22744](https://github.com/can1357/oh-my-pi/issues/22744)).
- Pasting code with angle-bracketed types no longer triggers a false secret warning.
- Viewing a `/tan` tangent no longer shows the tangent’s own card at the end of its transcript.
- Composer predictions, `/btw`, recaps, handoff, auto-learn, and native compaction now preserve the conversation settings and context needed to reuse its prompt cache, including in Persistent mode and with External Thinking enabled. Persistent-mode forks and tangents also reuse the cache on their first request ([#22767](https://github.com/can1357/oh-my-pi/issues/22767)).
- Replanning todos no longer replaces the session title with an example title from the title-generation prompt.
- With `memory.backend: mnemopi`, the first `omp -p` or RPC prompt after startup now includes automatically recalled memories, and `recall` works on that first turn ([#22729](https://github.com/can1357/oh-my-pi/issues/22729)).

### Removed

- Removed the `out://` mid-turn reply channel and its `out.enabled` setting. The agent now replies in its final message.

## [19.6.0] - 2026-12-12

### Added

- Toggle `/precise` mode (exclusive with `/plan`, `/vibe`, and `/goal`) to automatically continue turns when Jev detects cut corners, up to 3 corrections before marking the session done.
- Choose `/effort persistent` or `--thinking persistent` on supported Codex models such as GPT-6.3 Astra for long-running work with a renewable task deadline.
- Read a file or directory at a Git revision with `git://show/<rev>:<path>`, without checking it out.
- Set `compat.uncachedInstructions: false` in `models.yml` for an OpenAI Responses proxy that rejects `developer` messages; GPT-6.2 and later then send system prompts in `instructions` ([#22716](https://github.com/can1357/oh-my-pi/pull/22716) by [@TatsukiMeng](https://github.com/TatsukiMeng))
- See each turn's time, tokens and cost under the answer that ends it in the terminal UI too (`4.0s · 3K tok · $0.02 this turn`), the same line Tern shows.
- Pick what usage lines show with `display.usage.items`: turn time, tokens and cost under a turn's last answer (the default), and each request's time, Δ, duration, input, output, cache, time to first token, speed and cost under it. Turn them all off with `display.usage.enabled`.

### Changed

- `display.usage.items` replaces `display.showTokenUsage` and `display.showTurnTime`; your existing values carry over. Usage Items is hidden in settings while Usage Lines is off.
- In Tern, `/tan` shows its card as soon as you send it, with animated dots until the tangent is named, instead of "Naming background tan…" and "Dispatched background tan …" lines in chat.
- `omp usage` and `/usage` now show one Google AI Ultra monthly allowance and list each model's share below it. The status line shows the account total.
- `/fast` and `/ultrafast` autocomplete now indicate when the current model has no matching speed tier
- Switching models with `/switch` or Alt+P now applies immediately, even when the context exceeds the new model's window. Compaction runs before your next message, starting with spotlight → shake (even below the idle compaction threshold when the new model would compact anyway), and you can dismiss it from the composer. Cancelling compaction no longer cancels the switch.
- In a terminal ask form, PgUp/PgDn now page through a question taller than the card before moving to the previous or next question ([#22645](https://github.com/can1357/oh-my-pi/pull/22645) by [@RiriAgent](https://github.com/RiriAgent)).
- The mouse wheel over a terminal ask form now scrolls a question taller than the card, then the transcript once the question's edge is reached ([#22646](https://github.com/can1357/oh-my-pi/pull/22646) by [@RiriAgent](https://github.com/RiriAgent)).

### Fixed

- The Agent Hub transcript viewer shows a duration for turns started by a `/skill:` or collab prompt.
- Codex request usage rows now count orchestration tokens, so their input, output and cache add up to the turn's totals and match its cost.
- Returning to an idle session or subagent view no longer times its next run without a prompt from the earlier prompt.
- Typing into a cold session no longer offers or starts Spotlight compaction for a Stencil account whose Spotlight access is unconfirmed: the pending-compaction chip shows the next method while omp checks access, then switches to Spotlight once access is confirmed
- <kbd>Home</kbd>/<kbd>End</kbd> in the Agent Hub now select the first/last agent in the roster and the first/last row in Activity ([#22675](https://github.com/can1357/oh-my-pi/issues/22675))
- Launches with `--append-system-prompt`, which Tern passes to every omp it starts, show the first frame right away instead of ~300 ms later
- ACP `tool_call` locations for edits carry the first changed line, so hosts such as Zed follow the edit instead of reopening the file at its first line ([#22551](https://github.com/can1357/oh-my-pi/pull/22551) by [@brainrake](https://github.com/brainrake))
- Magic keywords in a `/skill:` draft now glow in the sent skill card, as they do in a user bubble ([#22575](https://github.com/can1357/oh-my-pi/issues/22575)).
- A bash result saved to the session file no longer keeps the arguments of the programs the command started, so a token passed as `curl -H "Authorization: Bearer $(secret-tool lookup …)"` stays out of it, as other expanded values already did ([#22555](https://github.com/can1357/oh-my-pi/pull/22555) by [@tenko-labs](https://github.com/tenko-labs))
- HTML session exports now show text and images in skill prompts and other custom messages instead of raw JSON ([#22628](https://github.com/can1357/oh-my-pi/pull/22628) by [@Epiphany-Leave](https://github.com/Epiphany-Leave)).
- On Windows, `omp plugin marketplace add` and `update` of a git marketplace no longer fail with `EPERM` while antivirus software scans the fresh clone ([#22661](https://github.com/can1357/oh-my-pi/pull/22661) by [@coconutbird](https://github.com/coconutbird)).
- `omp -p` runs whose subagents ran on worker threads no longer exit with code 1 and "the event loop drained while it was still pending" while the last subagent session shuts down ([#22629](https://github.com/can1357/oh-my-pi/pull/22629) by [@Dangerboi](https://github.com/Dangerboi))
- A printed `tab.observe()` element now lists its states right after its role (`[5] checkbox checked=false "…"`), so the output's column cap cuts a paragraph-long label before a checkbox's `checked=false` ([#22652](https://github.com/can1357/oh-my-pi/pull/22652) by [@will-bogusz](https://github.com/will-bogusz))
- A Chromium the browser tool starts from an `app` executable path on omp's own profile now has printing off and no password-leak dialog, like managed Chromium ([#22653](https://github.com/can1357/oh-my-pi/pull/22653) by [@will-bogusz](https://github.com/will-bogusz))
- Thinking panels now hide placeholder-only reasoning, including `reasoning unavailable`, without hiding real thinking from the same reply.
- Idle compactions now show one expandable divider with the trigger and token counts, including when reopening older sessions.
- In Tern, consecutive reasoning summaries now share one timeline and timer instead of starting another “Thinking…” section.
- Shake no longer leaves `[shaken ~N tokens …]` placeholders inside past tool calls, which led models to repeat those calls with the placeholder as their input. A large tool input is now dropped together with its output, and sessions shaken by earlier versions show those inputs intact again.
- Fixed raw SSE diagnostics keeping large decoded stream chunks in memory through short captured lines and event names ([#22612](https://github.com/can1357/oh-my-pi/pull/22612) by [@brendangreenley](https://github.com/brendangreenley)).
- Waking a parked subagent in the same process no longer brings hidden skills back into its prompt ([#22610](https://github.com/can1357/oh-my-pi/pull/22610) by [@shgew](https://github.com/shgew)).
- `find` reserves time to verify matches when the keyword scan or ranking stalls, and checks the strongest candidates first ([#18335](https://github.com/can1357/oh-my-pi/issues/18335), [#18853](https://github.com/can1357/oh-my-pi/issues/18853), [#22613](https://github.com/can1357/oh-my-pi/pull/22613) by [@Dave3991](https://github.com/Dave3991)).
- Shake, spotlight, smolscan, and per-turn pruning now trim history behind an OpenAI remote compaction when the active model reads that history instead of replaying the remote compaction.
- MCP OAuth logins now request the scope named by the server's `WWW-Authenticate` challenge (such as `offline_access`) over the resource's `scopes_supported`, so the login can be refreshed ([#22631](https://github.com/can1357/oh-my-pi/pull/22631) by [@loup-peluso](https://github.com/loup-peluso)).
- `/ultrafast` and a configured `ultrafast` tier now fall back to Fast on models such as GPT-6.3 Astra. `/ultrafast` reports the fallback instead of saying Ultrafast is enabled.
- rejected `/fast` and `/ultrafast` commands now fail instead of reporting success to ACP hosts
- An MCP OAuth login that expired without a refresh token, or whose refresh its authorization server refused, is no longer sent: the server is connected without credentials and a warning names the reason and `/mcp reauth`; a server that then refuses reports the login as needing renewal ([#22633](https://github.com/can1357/oh-my-pi/pull/22633) by [@loup-peluso](https://github.com/loup-peluso)).
- Closing one session under a supervisor that kills its process tree (such as Paseo) no longer takes down the shared omp daemon that other sessions use, and closing a session after its daemon connection was lost no longer fails with "Session lease daemon connection was lost" ([#22618](https://github.com/can1357/oh-my-pi/issues/22618))
- Removed `KEY=value` environment-assignment guessing from pasted secret detection; pasting now flags only known credential patterns, connection-URL passwords, and standalone high-entropy tokens.
- Tern shows compaction results once, on the token divider. Model switches, speed changes, tool toggles and settings saves no longer repeat what’s on screen. Command output and warnings stay readable in chat.
- Terminal program status (OSC 7501) and the title now report `working` as soon as you submit a prompt, instead of after its preparation finishes, and return to `idle` if the prompt is cancelled or fails before the turn starts ([#22637](https://github.com/can1357/oh-my-pi/issues/22637)).
- Provider warnings from a subagent’s task completion probe now identify the subagent’s session instead of its parent’s ([#22609](https://github.com/can1357/oh-my-pi/pull/22609) by [@shgew](https://github.com/shgew)).
- An `eval` cell that moved to the background no longer keeps its spinner turning, and the terminal repainting, after the call returns; finished tool cards always draw still ([#22585](https://github.com/can1357/oh-my-pi/pull/22585) by [@glowingsteam](https://github.com/glowingsteam)).
- Fixed queued ACP prompts hanging when their session is closed ([#22599](https://github.com/can1357/oh-my-pi/pull/22599) by [@jorgoose](https://github.com/jorgoose)).
- Fixed the status line usage segment staying blank on an idle session after switching model or account while a usage fetch was still running, until the next event or usage poll (none with `usage.refreshInterval` off) ([#22596](https://github.com/can1357/oh-my-pi/pull/22596) by [@jorgoose](https://github.com/jorgoose))
- Fixed a hidden goal-continuation turn sometimes starting while the exit prompt asks whether to remove this session's worktrees, writing into a worktree about to be removed ([#22597](https://github.com/can1357/oh-my-pi/pull/22597) by [@jorgoose](https://github.com/jorgoose))
- Fixed background `/compact handoff` summaries being discarded when threshold auto-compaction starts during generation ([#22600](https://github.com/can1357/oh-my-pi/pull/22600) by [@jorgoose](https://github.com/jorgoose)).
- Fixed an abort during the short delay before a TTSR retry leaving the TTSR abort flag set, so a later unrelated abort was treated as a silent TTSR rewind ([#22601](https://github.com/can1357/oh-my-pi/pull/22601) by [@jorgoose](https://github.com/jorgoose))
- A running session now uses an MCP OAuth login stored by another omp process (for example `/mcp reauth` in another terminal) on its next connect, instead of connecting without an `Authorization` header until it restarts ([#22632](https://github.com/can1357/oh-my-pi/pull/22632) by [@loup-peluso](https://github.com/loup-peluso)).
- ACP sessions now pick up rule and context-file edits made while `omp acp` runs; each `session/new`, `session/load` and `session/fork` reads them from disk ([#22627](https://github.com/can1357/oh-my-pi/pull/22627) by [@nick-maderight](https://github.com/nick-maderight))
- A session no longer keeps running after the `yield` that completes a workpool batch: it ends the run, as the task executor already did ([#22554](https://github.com/can1357/oh-my-pi/pull/22554) by [@Dangerboi](https://github.com/Dangerboi))
- In `/btw` questions and follow-ups, you can see pasted images instead of raw attachment tags and local file paths ([#22724](https://github.com/can1357/oh-my-pi/pull/22724) by [@wolfiesch](https://github.com/wolfiesch))

### Removed

- Removed the `read` tool's `rev` parameter; read files at a revision with `git://show/<rev>:<path>` instead.
- `/fast` and `/ultrafast` now update the model indicator in Tern without a redundant popup. Unsupported speeds show a warning instead, with `/fast on` suggested when available.
- Charts and SVG figures now draw their six series colors (`--c1`…`--c6`) distinct in every theme; in themes such as `mahogany` and `onyx` the first two series of a stacked bar no longer share one color ([#22605](https://github.com/can1357/oh-my-pi/issues/22605))

## [19.5.1] - 2026-12-11

### Added

- Added the CoralBricks subscription provider (`coralbricks-subscription`) for DeepSeek V4.1 Flash Value, DeepSeek V4.1 Flash Abliterated, and Amazon Ergo 1.0 Value. Its one-at-a-time plan limit defaults per subscription credential across omp processes in a config root, best-effort when the shared slot broker is unavailable ([#22493](https://github.com/can1357/oh-my-pi/pull/22493) by [@iamtimmy](https://github.com/iamtimmy))
- Use `omp -p --output-schema <json|path>` to return a schema-valid result from a headless run, even with `--no-tools`. Text mode prints only the result JSON. Validation is strict by default; use `--output-schema-mode permissive` to opt out of strict mode. The run exits with code 4 if it produces no valid result ([#22397](https://github.com/can1357/oh-my-pi/pull/22397) by [@Dangerboi](https://github.com/Dangerboi)).
- Press Escape before a turn produces any output to withdraw it and restore the prompt to the editor without leaving an empty interrupted turn.
- Large `read` results on Google AI Ultra Gemini 4 Carbon now use Snapcompact frames on the direct Google Interactions endpoint when `snapcompact.toolResults` is enabled ([#22401](https://github.com/can1357/oh-my-pi/pull/22401) by [@will-bogusz](https://github.com/will-bogusz)).
- Set `mnemopi.denseMinCosine` to control the minimum cosine similarity for vector-only memory recall. It overrides both `MNEMOPI_DENSE_MIN_COSINE` and the model default ([#21805](https://github.com/can1357/oh-my-pi/issues/21805)).
- JavaScript eval cells can cancel individual tool calls with `tool.<name>(args, { signal })` without stopping the cell or its other calls. Cancellation also stops a running shell command, and an already-aborted signal prevents the call from starting ([#22369](https://github.com/can1357/oh-my-pi/pull/22369) by [@gregheerkens](https://github.com/gregheerkens)).
- Inspect repositories with `git://status`, `git://log`, and `git://` diff ranges (`..` and `...`), with `?stat=1` and `?path=` filters. Use `read` with `rev` to inspect files or directories at a Git revision without checking it out ([#22495](https://github.com/can1357/oh-my-pi/pull/22495) by [@asuffield](https://github.com/asuffield), [#22497](https://github.com/can1357/oh-my-pi/pull/22497) by [@asuffield](https://github.com/asuffield)).

### Changed

- The Max In-Flight Requests settings editor shows a provider's plan limit, refuses a value above it, and says that clearing your limit keeps the plan limit. Step summaries skip plan-capped providers the same way they skip providers you capped ([#22493](https://github.com/can1357/oh-my-pi/pull/22493) by [@iamtimmy](https://github.com/iamtimmy))
- Hashline edit errors show surrounding lines that can be used immediately to retry the edit. An edit header with no operations now lists the supported operation forms.
- `git://diff` and `git://commit` now preserve patches for large files and save patches larger than 64 KiB to `local://<N>.log` ([#22496](https://github.com/can1357/oh-my-pi/pull/22496) by [@asuffield](https://github.com/asuffield)).

### Fixed

- Separated the automatic thinking marker from the resolved thinking-level icon in the status line ([#22512](https://github.com/can1357/oh-my-pi/pull/22512) by [@akainth015](https://github.com/akainth015)).
- Corrected the environment variable guide: `PI_NO_SYNC_OUTPUT` disables synchronized terminal output only when set to `1`, and unused terminal flags are no longer listed ([#22538](https://github.com/can1357/oh-my-pi/pull/22538) by [@eggpeat](https://github.com/eggpeat)).
- When a response stream stalls, recovery now preserves text already shown and discards unfinished tool calls ([#22511](https://github.com/can1357/oh-my-pi/pull/22511) by [@yeongjunyoo](https://github.com/yeongjunyoo)).
- On macOS, Homebrew upgrades initiated by omp retain older versions to protect active sessions. Later upgrades try to remove unused versions according to Homebrew cleanup preferences. If cleanup is deferred, close sessions using older versions before running `brew cleanup can1357/tap/omp` ([#22529](https://github.com/can1357/oh-my-pi/pull/22529) by [@AbyssSkb](https://github.com/AbyssSkb)).
- The status line’s `cache_hit` rate now reflects only the main agent’s assistant turns since the most recent compaction or reset, excluding auxiliary and subagent calls ([#22366](https://github.com/can1357/oh-my-pi/issues/22366)).
- Headless runs with `-p --wait-async` now wait for shell jobs with a finite timeout so the model receives their results. Without the flag, those jobs remain observe-only ([#22422](https://github.com/can1357/oh-my-pi/issues/22422)).
- Observe-only background jobs no longer invalidate a subagent’s completed `yield`. Running-job notices now list only jobs that keep the run open ([#22457](https://github.com/can1357/oh-my-pi/pull/22457) by [@Dangerboi](https://github.com/Dangerboi)).
- Structured subagent reminders now identify the final chance to submit a complete `yield`, explain when workpool workers must return a keyed item, and clarify strict-mode requirements in task and `yield` retries ([#22456](https://github.com/can1357/oh-my-pi/pull/22456) by [@Dangerboi](https://github.com/Dangerboi)).
- When a subagent run reopens, newly yielded sections can replace its previous result. Finalizing without data no longer pulls in sections from before that finalization ([#22458](https://github.com/can1357/oh-my-pi/pull/22458) by [@Dangerboi](https://github.com/Dangerboi)).
- The setting to hide thinking blocks now also hides them while responses stream ([#22414](https://github.com/can1357/oh-my-pi/issues/22414)).
- Session titles made from leaked model control tokens are discarded and regenerated on the next turn ([#22502](https://github.com/can1357/oh-my-pi/pull/22502) by [@Xytronix](https://github.com/Xytronix)).
- URL reads no longer launch a headless browser when `browser.enabled` is off ([#22403](https://github.com/can1357/oh-my-pi/issues/22403), [#22427](https://github.com/can1357/oh-my-pi/pull/22427) by [@Yahiro025](https://github.com/Yahiro025)).
- HTML session exports now show Python code and output in the transcript, with searchable code previews in the sidebar ([#22531](https://github.com/can1357/oh-my-pi/pull/22531) by [@Epiphany-Leave](https://github.com/Epiphany-Leave)).
- Non-interrupting stream rules now fire on retried tool calls when the original turn failed, such as after a rate limit ([#22484](https://github.com/can1357/oh-my-pi/pull/22484) by [@Xytronix](https://github.com/Xytronix)).
- `history://current` and `history://current/full` now honor `?detail=`, `?budget=`, and `?turns=` just like `history://<id>`. Invalid `?detail=` values now report the supported kinds and levels ([#22441](https://github.com/can1357/oh-my-pi/pull/22441) by [@wolfiesch](https://github.com/wolfiesch)).
- Experimental context rollover now preserves the original request alongside later user corrections and cancellations that are still in the retained conversation ([#22429](https://github.com/can1357/oh-my-pi/pull/22429) by [@vgy789](https://github.com/vgy789)).
- When a setting changes a tool’s parameters mid-session, the tool catalog in the system prompt now updates to match. This includes Gemini’s default configuration ([#22509](https://github.com/can1357/oh-my-pi/pull/22509) by [@Xytronix](https://github.com/Xytronix)).
- ACP sessions closed in plan mode now reopen in ACP with the model and effort used before planning. Opening the same session in the terminal UI resumes it in plan mode ([#22426](https://github.com/can1357/oh-my-pi/pull/22426) by [@antiquelooper](https://github.com/antiquelooper)).
- The task tool’s agent list now shows each agent’s configured model override or frontmatter model, including fallback candidates in order ([#22485](https://github.com/can1357/oh-my-pi/pull/22485) by [@Xytronix](https://github.com/Xytronix)).
- Switching models now respects the new model’s Snapcompact frame rules even when both models use the same primary frame size ([#22399](https://github.com/can1357/oh-my-pi/pull/22399) by [@will-bogusz](https://github.com/will-bogusz)).
- Structured subagent results preserve JSON-looking strings as written when the schema already accepts them ([#22397](https://github.com/can1357/oh-my-pi/pull/22397) by [@Dangerboi](https://github.com/Dangerboi)).
- The model frontier chart no longer plots TEE and Vertex AI MaaS routes as duplicate models. Workers and the main thread now report consistent intelligence and speed ratings when providers classify the same model ID differently ([#22431](https://github.com/can1357/oh-my-pi/pull/22431) by [@wolfiesch](https://github.com/wolfiesch)).
- Failed ACP `session/prompt` requests now include the provider’s error message, such as a usage-limit or invalid-model error ([#22407](https://github.com/can1357/oh-my-pi/issues/22407)).
- Approving a plan and compacting context now uses the model selected under “continue with” even when planning did not use a dedicated `plan` model ([#22392](https://github.com/can1357/oh-my-pi/issues/22392)).
- RPC `select` prompts for tool approvals now include `approval: true` so headless hosts can display them as permission requests ([#22046](https://github.com/can1357/oh-my-pi/issues/22046), [#22406](https://github.com/can1357/oh-my-pi/pull/22406) by [@sachinsingh018](https://github.com/sachinsingh018)).
- Hindsight now preserves the final turns when a session ends during a memory write and retries the save on the next start. `full-session` mode updates the existing session document, while `last-turn` mode saves the final turns separately ([#22024](https://github.com/can1357/oh-my-pi/issues/22024)).
- Sessions and advisors that switch to a fallback model during a long tool loop now return to the primary model on the next turn after its cooldown ends, without requiring a new prompt ([#22363](https://github.com/can1357/oh-my-pi/pull/22363) by [@sjawhar](https://github.com/sjawhar)).
- In Tern, pressing Escape twice opens rewind with the latest item selected, even if you quickly press Escape a third time.
- Saved `wait` results no longer include live bash widgets, which can contain text from intermediate pipes ([#22556](https://github.com/can1357/oh-my-pi/issues/22556)).
- Fixed first-turn memory auto-recall (Hindsight, Mnemopi) searching the injected skill instructions instead of what you typed after `/skill:<name>` ([#22543](https://github.com/can1357/oh-my-pi/issues/22543))

## [19.5.0] - 2026-12-11

### Breaking Changes

- Use `@int:` (Integrations) in place of `@mcp:` and rename the theme symbol `mention.mcp` to `mention.integration`.

### Added

- Select Computer use or Browser via `@computer`, `@browser`, or `@int:` and send your prompt to enable it for the session.
- Right-click a running or queued job in Tern’s working row to view its details or cancel it individually.
- Recover from repeated reasoning-only refusals by trying configured fallbacks, then retrying once at a lower reasoning effort when available, without sharing tool output with another model. The next tool round uses the original effort.
- Use `/handoff --local` to save a reviewable brief for a fresh session in the same workspace, even if the provider refuses or is offline. The brief includes the task, tool outcomes, and paths referenced by tool calls, but excludes assistant reasoning and raw tool output.
- Opt in to Save Refused Requests under Settings → Providers → Privacy (`providers.anthropic.dumpRefusals`) to save refused Claude requests and partial replies to `~/.omp/logs/http-400-requests/`. Each report shows response events in order, with timing and token counts; raw payloads are kept in a separate private log.
- Run slash commands and subcommands without sending your draft. Enter runs the selected command, and Tab completes a command name or runs the highlighted subcommand.
- Move a Tern session with the folder picker in the composer, which runs `/move` for the selected directory.
- Enable `providers.webSearchProviderChoice` to let the model select a configured search engine for each `web_search` call. If the selected engine fails, the call reports the failure instead of falling back ([#21775](https://github.com/can1357/oh-my-pi/pull/21775) by [@Xytronix](https://github.com/Xytronix)).
- Inspect the shared context given to newly spawned subagents by expanding it above their assignments.
- Follow running `/tan` tangents in live Tern cards without interrupting the main conversation. Cards show current activity, then the full report with duration, token usage, and cost. Click a card header to message the tangent directly; its reply appears in a separate card without waking the main agent.

### Changed

- Tern renders streamed images at their final size as soon as they appear and places consecutive images side by side.
- Prompt-cache warming now uses only known low-cost refreshes: first-party Anthropic pre-warming and one-token Amazon Bedrock Converse requests. OpenRouter, gateways and proxies, Factory Droid, and Bedrock’s Anthropic Messages routes let their caches expire instead. If an Anthropic endpoint rejects pre-warming, OMP stops refreshing rather than replaying the request.
- The `cache` indicator assumes a five-minute prompt-cache lifetime when the model declares none. For Claude subscriptions, `providers.anthropic.cacheKeepalive` is now on by default: while it keeps the cache warm, OMP skips its own refresh requests and does not compact on resume.
- Idle compaction (`compaction.idleEnabled`) is now on by default. After the prompt cache goes cold, sessions over 200K tokens compact before the next prompt using Spotlight, or shake if Spotlight is unavailable. Compaction labels identify the method and mark cold resumes with a snowflake or `[cold]` in ASCII. Disable idle compaction under Settings → Context → Idle Compaction.
- Removed the “Carry Foreign Reasoning to Claude” setting. Tool results no longer include notes from another model’s reasoning, and archived reasoning is excluded from Claude’s history and archive tools and from SDK profiler display snapshots. Saved transcripts and native reasoning replay are unchanged.
- Returning from a subagent updates only new or changed messages in the main transcript instead of redrawing the conversation.
- File mentions and path completion no longer suggest OS metadata files such as `.DS_Store`, AppleDouble sidecars, `Thumbs.db`, and `desktop.ini`.
- The default edit mode is now `sloppy`. Start edits with `@@:open path`; pair `@@:find` with `@@:rep` for one match or `@@:repn` for all matches, or use `@@:before` and `@@:after` to insert text. Edit bodies use raw source text; escape literal header lines with a leading backslash.
- Tern’s wait consoles show the current shell step, or the last completed step, instead of a clipped copy of the script.
- `/tan` output identifies tangents by name rather than job ID.
- Imports from Claude Code, Codex, and Antigravity display recorded calls as native OMP tool cards, with details such as exit codes, line numbers, and diffs. Imported plans become session todos, and Claude Code `!` commands appear as bash executions with their recorded output.
- Import pickers now work like `--resume`: they show sessions from the current folder by default, and Tab switches to sessions from all projects.
- `--from-codex` supports newer Codex sessions, including code-mode scripts displayed as `eval` cards and replies recorded only as turn items.
- Imported Codex and Claude Code sessions no longer display injected context and notifications as your prompts, but the model still receives them. Claude Code slash commands run with arguments are displayed as `/name args`.
- `/move` changes the directory of an empty session without adding a transcript notice.
- Tern and the terminal show readable summaries of eval helper calls, including targets, results, and errors. Tern also supports expandable result details and shows phases and agents the cell is waiting on.
- `omp mv` supports moves across filesystems and, with a compatible daemon, pauses and resumes live sessions at the new location without stopping their processes. Moves still work without daemon coordination.
- Install scripts and automatic WebKit installation verify Stencil’s signed release manifest and use its checksums to validate downloads. Install scripts now require `openssl` on macOS and Linux ([#22419](https://github.com/can1357/oh-my-pi/pull/22419) by [@H4vC](https://github.com/H4vC)).
- Search ranking, table charts, parallel-task planning, and memory recall use fewer input tokens in judge requests.
- The judgment cache uses about one-third as much disk space and retains the newest 10,000 answers per question across judge models. Existing caches migrate automatically in the background.
- The jobs sheet follows output redirected to a file or pipe. You can pin an output source from the menu and switch back with Follow live.
- Tern’s rewind page shows branch counts on the turns where conversations fork and lets you compare branches side by side. At a fork, Left and Right stay within its branches. Up and Down let you select individual messages, reasoning blocks, reply text, or tool calls; rewinding keeps the selected item and any corresponding tool results, while later content stays on the old branch.

### Fixed

- Rewind shows alternate branches even when a reminder or model change was recorded between turns.
- The browser side panel honors the installing OMP instance’s `PI_CONFIG_DIR`, `PI_NATIVES_DIR`, and `XDG_*_HOME` paths even when the browser starts without your shell profile. This preserves existing logins and prevents duplicate native add-ons that macOS may block ([#22524](https://github.com/can1357/oh-my-pi/issues/22524)).
- The model picker reports “pricing unknown” rather than “free” for Cursor models without a known rate ([#22528](https://github.com/can1357/oh-my-pi/issues/22528)).
- Unranked `find` matches preserve source indentation, including tabs when copying snippets in Tern.
- `--from-codex` imports compressed `.jsonl.zst` session logs.
- Manual and automatic shakes preserve the visible chat history while reducing the context sent to the model. Switching models checks whether compaction is needed before the next prompt, automatic compaction shows progress immediately, and repeated auto-shakes no longer briefly freeze the terminal.
- Local text prediction no longer crashes while compiling shaders on macOS 27.
- Failed requests show a single error in Tern, including when retries are exhausted.
- Backspace at the start of a Tern draft removes its `?`, `!`, or `$` mode chip.
- Table charts interpret scores such as `24/24` consistently even when row labels contain slashes, and no longer plot unrelated quantities on the same axis.
- On macOS, Antigravity CLI imports preserve session titles and hide auxiliary conversations even when `agy` is not running ([#22434](https://github.com/can1357/oh-my-pi/pull/22434) by [@wolfiesch](https://github.com/wolfiesch)).
- `omp mv` finishes in seconds rather than minutes on large session stores.
- Chat text preserves shell and template interpolations such as `${a}-${b}` instead of rendering them as math.
- Reduced UI stalls during model selection, request preparation with browser tools enabled, judge and background-job activity, and extension provider synchronization.
- Selecting a background job step that redirects output to a file shows the file’s live output instead of “No output yet.”
- Reduced UI stalls when checking long conversations for secrets or processing tool output with Spotlight.
- Fixed UI freezes when opening large sessions or resuming long sessions with background agents.
- OMP no longer freezes when another process locks the judgment cache.
- Syntax highlighting no longer freezes the UI on large Git diffs.
- `/force` reports when the current model cannot force a tool (including Claude Opus 5.5 and Sonnet 5.5), and eager todos use a reminder instead of claiming a forced call ([#22468](https://github.com/can1357/oh-my-pi/issues/22468)).
- On Windows, headed managed Chromium (`headed: true`) opens a visible desktop window instead of a hidden one ([#22459](https://github.com/can1357/oh-my-pi/issues/22459))

## [19.4.11] - 2026-12-10

### Breaking Changes

- A `disabledExtensions` list in a project config or a `--config` file now adds to the global list instead of replacing it, so an extension disabled globally stays disabled there unless that layer lists it in `enabledExtensions`; `disabledExtensions: []` still clears it ([#22389](https://github.com/can1357/oh-my-pi/pull/22389) by [@H4vC](https://github.com/H4vC))
- SDK: `cfgDisabledExtensions` is now the read-only effective list; write `cfgDisabledExtensionList` instead ([#22389](https://github.com/can1357/oh-my-pi/pull/22389) by [@H4vC](https://github.com/H4vC))

### Added

- Import Antigravity CLI (`agy`) conversations with `omp --from-agy` or `/resume @agy`: prompts, replies, thinking, tool calls with their results, images, agy's compactions, and the agy model and effort carry over ([#22386](https://github.com/can1357/oh-my-pi/pull/22386), with [#21005](https://github.com/can1357/oh-my-pi/pull/21005) by [@wtfsayo](https://github.com/wtfsayo))
- Caption each tool-calling step in one plain-English line above its usage metrics with `display.stepSummaries`, written by the `tiny` model role from the step's text, tool calls, and results ([#17456](https://github.com/can1357/oh-my-pi/pull/17456) by [@wolfiesch](https://github.com/wolfiesch))
- `enabledExtensions` setting: keeps an extension on even where another config layer disables it, e.g. a project re-enabling a global disable ([#22389](https://github.com/can1357/oh-my-pi/pull/22389) by [@H4vC](https://github.com/H4vC))

### Changed

- `omp update`, auto-update and the update notice install only builds whose signed build manifest verifies against Stencil's release key, taking the file's size and checksum from that manifest; a build without one is refused ([#22420](https://github.com/can1357/oh-my-pi/pull/22420) by [@H4vC](https://github.com/H4vC))
- `omp update --force` no longer downgrades to an older build than the one running ([#22420](https://github.com/can1357/oh-my-pi/pull/22420) by [@H4vC](https://github.com/H4vC))

### Fixed

- `/tree` (entry list and Branches graph), `/rewind` and `/resume` no longer grow one lane or nesting level per rewind: side branches close before the line they left continues at its own depth, and graphs or `/rewind` branch columns wider than the sheet show the ones around the selection with the rest behind `…`
- `/fork` inside Tern during a session's first turn opens the fork in a new pane instead of aborting the turn and forking in place; `/fork pane|window` in a multiplexer no longer launches the fork on a session file that was not written yet
- Local ONNX title models (e.g. LFM2.5 230M) load again instead of failing with `Cannot access 'worker' before initialization` (shown minified as `'l'` in release builds)
- `/extensions` no longer copies a project's `disabledExtensions` into the global config when an item is toggled; an item another config layer disables or re-enables shows why its switch is blocked instead of silently doing nothing ([#22389](https://github.com/can1357/oh-my-pi/pull/22389) by [@H4vC](https://github.com/H4vC))
- Fixed images and charts in Windows Terminal looking squashed and blurry when the profile sets a custom cell width or height (`font.cellWidth` / `font.cellHeight`); `/debug` terminal info shows the cell size images are laid out in ([#22385](https://github.com/can1357/oh-my-pi/pull/22385) by [@nszceta](https://github.com/nszceta)).

Older entries are archived in [packages/coding-agent/CHANGELOG.md@14f4382927dc](https://github.com/cybermonklabs/oh-my-pi/blob/14f4382927dcdd0159d3b7bfe55fcd161143d908/packages/coding-agent/CHANGELOG.md).
