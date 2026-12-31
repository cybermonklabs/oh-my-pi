Previous release commit: 0f5a4af00db31af9e44c5a8a2d4f4036d8a44d31

This release moves the fork from upstream 18.18.6 to upstream 19.9.0. The fork's changes were rebuilt on
19.9.0, not rebased, so few commits of the previous release (v18.18.6-sami.20261230-220904) are in this one
with their own patches. This list says, area by area, what became of what the previous release had.

Each line has one disposition:

- **Rebuilt**: this release has the behaviour, by the commit or code named.
- **Dropped by a ruling**: the maintainers decided to leave it out; the row says what takes its place.
- **Taken out by upstream**: upstream removed it, and the fork does not put it back.
- **Not used here**: none of our deployments uses it; the row says what happens if someone does.
- **Known limit, next release**: this release lacks it, and the next release brings it; the row gives the reason it can wait.
- **OPEN**: this release lacks it now; a repair or a decision is due before the release, and the row says what the release does then.

| Area | What the previous release had | Disposition | Where | Tests |
| --- | --- | --- | --- | --- |
| Session | History passes (prune, shake, smolscan) read history from before `/clear` | **Rebuilt** | `#readBoundaryId` stops at the `/clear` boundary (session-maintenance.ts) | Sessions, turns, compaction, model choice: 280 files judged, 219 same, 28/33 worse |
| Session | A thinking level picked between two fallback hops is restored at resume | **Rebuilt** | session-context.ts clears the saved level when a person picks one | Sessions, turns, compaction, model choice: 280 files judged, 219 same, 28/33 worse |
| Session | `display.historyReplayMessages`: a redraw does not build a whole long session at once | **Rebuilt** | same default of 1,000, also for running jobs | Terminal screens: 32 files judged, 29 same, 0/3 worse |
| Session | `omp --continue` passes over a session whose owner cannot be found | **Rebuilt** | only a held lease counts as owned (`isSessionOwnedElsewhere`) | Sessions, turns, compaction, model choice: 280 files judged, 219 same, 28/33 worse |
| Session | Input that arrives during `/new`, a switch, a reload or `/clear` | **Rebuilt** | the input goes back to its sender (f4edd42855, dd32e1110a) | Sessions, turns, compaction, model choice: 280 files judged, 219 same, 28/33 worse |
| Session | GPT-6.2: no tool result is pruned while the sent prefix is kept | **Rebuilt** | 25e5be8457, 54e4d87d62 | Sessions, turns, compaction, model choice: 280 files judged, 219 same, 28/33 worse |
| Session | GPT-6.2 keeps its earlier reasoning and cache after an effort change before a restart, thinking off, or a plugin that alters a request | **OPEN** | before this release: the reasoning and the cache stay in these cases | Sessions, turns, compaction, model choice: 280 files judged, 219 same, 28/33 worse |
| Session | A plugin update changes a tool while the prompt cache is warm | **Dropped by a ruling** | the old declaration stays until the next compaction or an hour's pause, and the model is told | Sessions, turns, compaction, model choice: 280 files judged, 219 same, 28/33 worse |
| Session | A tool description that changes alone is told to the model | **Known limit, next release** | the new description arrives with the next compaction | Sessions, turns, compaction, model choice: 280 files judged, 219 same, 28/33 worse |
| Session | Held settings, the kept system prompt and append-only model context (about 65 commits) | **Dropped by a ruling** | this release uses upstream's form | Sessions, turns, compaction, model choice: 280 files judged, 219 same, 28/33 worse |
| Session | The short resume and its records (about 35 commits, with c710a2f742) | **Dropped by a ruling** | every open reads the whole session | Sessions, turns, compaction, model choice: 280 files judged, 219 same, 28/33 worse |
| Session | A turn that waits for a cooling model says so, with the model, the cause and the end | **OPEN** | before this release: a notice and a log line while the turn waits | Sessions, turns, compaction, model choice: 280 files judged, 219 same, 28/33 worse |
| Session | What arrives while a provider compacts stays in the context, and a compaction the present model cannot read is not stored | **Rebuilt** | 2c3ba79b62 | Sessions, turns, compaction, model choice: 280 files judged, 219 same, 28/33 worse |
| Session | The whole `snapcompact` archive reaches the model at a gateway | **Rebuilt** | 73f33da54e | Sessions, turns, compaction, model choice: 280 files judged, 219 same, 28/33 worse |
| Session | A prompt does not slip in before a manual handoff; Esc stops a handoff; a run is not held by other sessions' writes | **Rebuilt** | other form: `/compact` claims the session at once, a handoff runs in the background, and a write waits only for its own file | Sessions, turns, compaction, model choice: 280 files judged, 219 same, 28/33 worse |
| Session | A turn without tools does not write Claude's cache again | **Known limit, next release** | 39 turns and about 61 dollars in three days on one host | Sessions, turns, compaction, model choice: 280 files judged, 219 same, 28/33 worse |
| Session | The context figure counts the newest answer | **Known limit, next release** | it decides none of 396,724 real requests differently | Sessions, turns, compaction, model choice: 280 files judged, 219 same, 28/33 worse |
| Session | A change of one entry is kept when a second program without a lease writes the whole session | **Known limit, next release** | e8b98f28 repairs it, first in line | Sessions, turns, compaction, model choice: 280 files judged, 219 same, 28/33 worse |
| Session store | `OMP_SESSION_STORAGE=module` (a session store loaded from a JavaScript module) | **Not used here** | no deployment sets it; this release accepts only `file` and `sql` and stops at start on any other value | Sessions, turns, compaction, model choice: 280 files judged, 219 same, 28/33 worse |
| Session store | MySQL/MariaDB `FORCE INDEX (PRIMARY)` on four parts statements (5fcd52596c, 03c2f4e108) | **Not used here** | our session stores are PostgreSQL; the MySQL dialect stays, without these hints | Sessions, turns, compaction, model choice: 280 files judged, 219 same, 28/33 worse |
| Model providers | A 429 on the limited model is handed to the fallback chain after one request | **Rebuilt** | 329944fd67 | Requests to the providers: 80 files judged, 48 same, 10/22 worse |
| Model providers | Claude prompt-cache checkpoints kept when a run returns from another model | **Rebuilt** | 46096f95d0, b33fb454, f362bad3 | Requests to the providers: 80 files judged, 48 same, 10/22 worse |
| Model providers | `stream_options` sent only to OpenAI's own endpoint | **Rebuilt** | 6b9396e356 | Requests to the providers: 80 files judged, 48 same, 10/22 worse |
| Model providers | "Credit balance too low" waited out instead of ending the run | **Rebuilt** | 008feb62b2 | Requests to the providers: 80 files judged, 48 same, 10/22 worse |
| Model providers | Redacted reasoning and the fallback mark kept behind a gateway | **Rebuilt** | 403b559368 | Requests to the providers: 80 files judged, 48 same, 10/22 worse |
| Model providers | A `cyber_policy` refusal: one send, the walk past OpenAI for turns, advisors, compactions, images and speech | **Rebuilt** | c552bbfea5, 7aebd1055d, ca5ba4fa75, e6bd253ee4 | Requests to the providers: 80 files judged, 48 same, 10/22 worse |
| Model providers | The same walk for judgments, eval `completion()`, web search, titles, commit messages and Mnemopi calls | **OPEN** | before this release: these calls also walk past a refused OpenAI model | Requests to the providers: 80 files judged, 48 same, 10/22 worse |
| Model providers | A key command that fails once is waited out and read again | **Rebuilt** | 08dcdf5a48 | Requests to the providers: 80 files judged, 48 same, 10/22 worse |
| Model providers | `providers.anthropic.serverSideFallbackModels` | **Rebuilt** | e28e4c0205 | Requests to the providers: 80 files judged, 48 same, 10/22 worse |
| Model providers | A stored Anthropic Console login is kept beside a subscription login of the same organization | **Rebuilt** | 7de4f9d871 | Requests to the providers: 80 files judged, 48 same, 10/22 worse |
| Model providers | Signing in and running with an Anthropic Console login (API billing) | **OPEN** | this release keeps a stored Console grant unused; a decision is due before the release | Requests to the providers: 80 files judged, 48 same, 10/22 worse |
| Model providers | Google's API gets the model id that its endpoint listed | **Rebuilt** | c711faa956 | Requests to the providers: 80 files judged, 48 same, 10/22 worse |
| Model providers | `OPENAI_BASE_URL` and `ANTHROPIC_BASE_URL` move every request that sends the vendor's key | **Rebuilt** | 2a725a161f | Requests to the providers: 80 files judged, 48 same, 10/22 worse |
| Model providers | Thinking level `auto` does not pay for the whole cache at each level change | **Rebuilt** | 359cf76ba3 | Requests to the providers: 80 files judged, 48 same, 10/22 worse |
| Model providers | Signed thinking of another Claude model is not sent after a switch | **Known limit, next release** | at most 1.9% of the input | Requests to the providers: 80 files judged, 48 same, 10/22 worse |
| Model providers | A provider's own repeat asks the call guard again | **Known limit, next release** | the call guard still holds each turn | Requests to the providers: 80 files judged, 48 same, 10/22 worse |
| Model providers | The Claude estimate leaves out thinking that is not sent | **Known limit, next release** | the estimate is too high, never too low, until the next reply | Requests to the providers: 80 files judged, 48 same, 10/22 worse |
| Model providers | When the whole gateway is down, a turn waits as long as before | **Known limit, next release** | GPT first: 110 s against 110 to 316 s; Claude first: 340 s against 397 to 637 s | Requests to the providers: 80 files judged, 48 same, 10/22 worse |
| Model providers | Claude's cache is kept warm at a gateway | **Known limit, next release** | 18 refreshes in 7 days on all our hosts, about 45 dollars a week | Requests to the providers: 80 files judged, 48 same, 10/22 worse |
| Model providers | `/btw` and other side requests wait while the model cools | **Known limit, next release** | only that one answer is lost | Requests to the providers: 80 files judged, 48 same, 10/22 worse |
| Agent loop | A handoff on Claude reads the run's cached prompt (no `tool_choice: none`) | **Rebuilt** | 183906aa77 | The agent loop: 29 files judged, 20 same, 4/5 worse |
| Agent loop | `/pause` holds every model request of the process | **Rebuilt** | 0f3cf81740, 15065f8ce2, aa5c803a8b | The agent loop: 29 files judged, 20 same, 4/5 worse |
| Agent loop | `/pause` with Bedrock or Vertex after a very long pause, and tool results of GitLab Duo or Cursor | **Known limit, next release** | two rare cases | The agent loop: 29 files judged, 20 same, 4/5 worse |
| Agent loop | Span attributes `omp.gen_ai.provider.id`, `omp.gen_ai.auth.kind` and the 5-minute/1-hour cache-write split | **OPEN** | before this release: the spans carry them again, so spend reports keep their provider route and cache split | The agent loop: 29 files judged, 20 same, 4/5 worse |
| Agent loop | A per-call extension message keeps its cache breakpoint | **Rebuilt** | 3eb6e08dee | The agent loop: 29 files judged, 20 same, 4/5 worse |
| Agent loop | A turn cut at its output limit keeps its tool choice when sent again | **Known limit, next release** | seen in no real run | The agent loop: 29 files judged, 20 same, 4/5 worse |
| Agent loop | JSON nested tens of thousands of levels deep in tool calls and frames | **Known limit, next release** | no real case is known; with secrets on, such a call fails and does not go out unmasked | The agent loop: 29 files judged, 20 same, 4/5 worse |
| Subagents | Closing one ACP session ends only its own agent tree | **Rebuilt** | 3972329dd3 | Subagents, tasks, revive, messages: 125 files judged, 81 same, 16/27 worse |
| Subagents | Unknown fields at every depth stay in a subagent's report | **Rebuilt** | 1c9a031c09 | Subagents, tasks, revive, messages: 125 files judged, 81 same, 16/27 worse |
| Subagents | `/restart` and `omp --restore` read only the head and tail of each subagent transcript | **OPEN** | before this release: a restore reads one transcript at a time and keeps only those that go on | Subagents, tasks, revive, messages: 125 files judged, 81 same, 16/27 worse |
| Subagents | An isolated run waits for a release under way before its worktree is removed | **OPEN** | before this release: an aborted run's partial work and the result's patch are kept | Subagents, tasks, revive, messages: 125 files judged, 81 same, 16/27 worse |
| Subagents | Work in a separate checkout is kept when its agent is removed | **Rebuilt** | other form: the hook runs after the park, and a second run on the same place is refused | Subagents, tasks, revive, messages: 125 files judged, 81 same, 16/27 worse |
| Subagents | A revived subagent masks the secrets of the project its root moved to | **Not used here** | needs `secrets.enabled`, which no deployment sets | Subagents, tasks, revive, messages: 125 files judged, 81 same, 16/27 worse |
| Subagents | A message to a subagent whose transcript is open in another window is refused | **Known limit, next release** | rare: two windows on one session tree | Subagents, tasks, revive, messages: 125 files judged, 81 same, 16/27 worse |
| Subagents | A message to a parked agent returns at once | **Known limit, next release** | the send returns once the agent is revived; nothing is lost | Subagents, tasks, revive, messages: 125 files judged, 81 same, 16/27 worse |
| Subagents | Marks of sent messages | **Rebuilt** | this release never drops them, so no answer goes out twice | Subagents, tasks, revive, messages: 125 files judged, 81 same, 16/27 worse |
| Subagents | The list of parked agents is built once per session tree | **Rebuilt** | one scan for each tree, again only when an agent of that scan is gone | Subagents, tasks, revive, messages: 125 files judged, 81 same, 16/27 worse |
| Subagents | The first `history://` read after a start does not wait for all earlier subagents | **Known limit, next release** | about 12 ms for each earlier subagent | Subagents, tasks, revive, messages: 125 files judged, 81 same, 16/27 worse |
| Subagents | A subagent that waits for a free slot is reported as queued | **Rebuilt** | f7a23bab6a | Subagents, tasks, revive, messages: 125 files judged, 81 same, 16/27 worse |
| Subagents | The log says why a message to an agent waits | **Known limit, next release** | no message is lost | Subagents, tasks, revive, messages: 125 files judged, 81 same, 16/27 worse |
| Subagents | The consult of an earlier session (`/seance`, agent `seance`, `sourceSession`) | **Dropped by a ruling** | removed; `session://` and `history://` remain | Subagents, tasks, revive, messages: 125 files judged, 81 same, 16/27 worse |
| RPC and SDKs | Entry patches in the Rust, Go and Python RPC clients | **Dropped by a ruling** | the clients listed `entry_patch` records as entries; docs/rpc.md says what a client does with them | RPC, ACP, print mode: 25 files judged, 21 same, 0/4 worse |
| RPC and SDKs | RPC result codes, `agentInvoked`, the prompt's own result, the output spool, commands during startup, the promise of `pi.sendMessage` | **Rebuilt** | ef13f7609c, 069dbe48b1, 20f3ea2821, 4aa7a9075b | RPC, ACP, print mode: 25 files judged, 21 same, 0/4 worse |
| RPC and SDKs | Events `user_wait_start` and `user_wait_end` | **Not used here** | our agent daemon lists the names and does nothing with them | RPC, ACP, print mode: 25 files judged, 21 same, 0/4 worse |
| RPC and SDKs | The SDKs read `get_tree` of a long session | **Known limit, next release** | `get_entries` works, and none of our programs calls `get_tree` | RPC, ACP, print mode: 25 files judged, 21 same, 0/4 worse |
| RPC and SDKs | `/live on\|off\|status` typed in RPC mode | **Rebuilt** | 97fd8792cc | RPC, ACP, print mode: 25 files judged, 21 same, 0/4 worse |
| Live | `/live` over OpenAI's API (`live.provider: openai`, `OMP_LIVE_PROVIDER`) | **Rebuilt** | 372202f402 | Settings and the rest: 84 files judged, 56 same, 10/18 worse |
| Extensions | Extension API `ctx.backgroundToolCall` | **Not used here** | none of our extensions calls it; an extension that calls it gets a `TypeError` | Settings and the rest: 84 files judged, 56 same, 10/18 worse |
| Extensions | Take back tagged input and cards; skills of a late extension; paths with `?`; an interrupted reinstall; a relayed command's origin | **Rebuilt** | in this release's own form | Settings and the rest: 84 files judged, 56 same, 10/18 worse |
| Extensions | Scopes on bare extension paths | **Taken out by upstream** | this release has no scopes on paths, so nothing can be misread | Settings and the rest: 84 files judged, 56 same, 10/18 worse |
| Extensions | Extension model calls: failure record and cooldown; a withdrawn queue read at each use | **Rebuilt** | extensibility/extensions/model-api.ts, extensions/runner.ts | Settings and the rest: 84 files judged, 56 same, 10/18 worse |
| Commands | `omp gc`, `--session-id`, `--resume`, `--resume-in-cwd`, `/btw`, `/retry` and `--restore` without a repeated tool | **Rebuilt** | present; blobs and archive stay off by default | Settings and the rest: 84 files judged, 56 same, 10/18 worse |
| Commands | `/extended-context`, `/compact` without a usable method | **Rebuilt** | upstream changes only the session; `/compact` adds `soft` | Settings and the rest: 84 files judged, 56 same, 10/18 worse |
| Commands | `/reload-plugins` | **Taken out by upstream** | now `/reload keep` | Settings and the rest: 84 files judged, 56 same, 10/18 worse |
| Commands | `gh` and `glab` run by omp see the environment of each run | **Rebuilt** | 69afd4ab57 | Tools (bash, read, edit, gh, LSP, search): 62 files judged, 42 same, 10/10 worse |
| Commands | A hex name of 41 to 64 digits in `git` gets a clear error | **Known limit, next release** | the error is unclear; nothing else changes | Tools (bash, read, edit, gh, LSP, search): 62 files judged, 42 same, 10/10 worse |
| Secrets | Masking of the store, titles, recaps, `/btw`, output files, collaboration and shares; a symlink in place of a private directory | **Rebuilt** | all callers present | Settings and the rest: 84 files judged, 56 same, 10/18 worse |
| Secrets | The token's hash in the recall record | **Rebuilt** | never written; old records are only read | Settings and the rest: 84 files judged, 56 same, 10/18 worse |
| Services | The project service broker (15 commits) | **Taken out by upstream** | replaced by upstream's daemon; services that the previous release started stay running and `omp ps` does not show them, so stop them before the update | Settings and the rest: 84 files judged, 56 same, 10/18 worse |
| Services | An abandoned browser run no longer blocks later ones | **Rebuilt** | upstream discards its runtime | Settings and the rest: 84 files judged, 56 same, 10/18 worse |
| Services | Processes left after a stop (a Chromium helper, an aborted `ssh://` transfer); two workers writing the image index; memory of a stopped worker | **Known limit, next release** | each is rare or small | Settings and the rest: 84 files judged, 56 same, 10/18 worse |
| Memory | Hindsight in mode `last-turn` keeps its place over a resume | **Known limit, next release** | mode `append`, which we use, is whole | Hindsight and Mnemopi: 36 files judged, 24 same, 0/12 worse |
| Errors and cost | Images past the provider's limit; empty failed turns after a prune; usage counted twice; a card stored twice; side requests; one shown error text | **Rebuilt** | present, partly in upstream's form | Settings and the rest: 84 files judged, 56 same, 10/18 worse |
| Errors and cost | Tokens of withdrawn tools are counted | **Rebuilt** | session/context-usage.ts | Settings and the rest: 84 files judged, 56 same, 10/18 worse |
| Errors and cost | Display text kept out of error decisions | **Known limit, next release** | a fault only with a home folder or log path that reads like an error message | Settings and the rest: 84 files judged, 56 same, 10/18 worse |
| Shell | The bash/zsh engine and its builtins | **Rebuilt** | 9c11b9f187 takes the fork's shell, builtins and native crates onto 19.9.0 from the fork's other line (0937feb22a); 181 of the 182 files in their tests directories at 0f5a4af0 are here, 114 byte for byte; changes made only on the previous release's line are the rows below | no test run cited |
| Shell | A timeout in a later minimizer segment ends the command's own jobs | **Rebuilt** | 243a883323 | no test run cited |
| Shell | `read`, `mapfile` and `select` keep no memory for endless input | **OPEN** | before this release: endless NUL bytes, `\` lines and empty replies hold no memory | no test run cited |
| Shell | `sed` matches GNU sed 4.9 at file ends, range ends, with `-u` and on non-UTF-8 input, and reports bad ranges, steps and escapes | **OPEN** | before this release: `sed -i 1,3q file` keeps the right lines, and with `-n -i` no line of one file lands in the next | no test run cited |
| Shell | `terminate` keeps its waits to their bounds by the clock | **OPEN** | before this release: each wait ends at its bound | no test run cited |
| Shell | A command's last output | **Rebuilt** | crates/shell/src/shell.rs, `next_read` | no test run cited |
| Bash tool | Return at once with `async`, the `cwd` argument, the private-path list off the main thread | **Rebuilt** | 4884dcc204, 9d6624ffb8, dbc2ffe78d | Tools (bash, read, edit, gh, LSP, search): 62 files judged, 42 same, 10/10 worse |
| Bash tool | Settings `bash.autoBackground.*` and `async.enabled` | **Taken out by upstream** | upstream 18.18.6 defined them; upstream 19.9.0 has neither | Tools (bash, read, edit, gh, LSP, search): 62 files judged, 42 same, 10/10 worse |
| Bash tool | `git worktree add` again on a path where the first try was killed | **Rebuilt** | 3d012181a0 | Tools (bash, read, edit, gh, LSP, search): 62 files judged, 42 same, 10/10 worse |
| MCP and configuration | Lazy MCP servers (`lazy: true`) | **Rebuilt** | 554a93d6be, 1dbb06e50c | Settings and the rest: 84 files judged, 56 same, 10/18 worse |
| MCP and configuration | A `models.yml` that fails to load keeps the last good one | **Rebuilt** | `#lastLoadedModelsConfig` in config/model-registry.ts | Settings and the rest: 84 files judged, 56 same, 10/18 worse |
| MCP and configuration | `gateway: litellm` providers in models.yml | **Rebuilt** | 5f21bee0fa, 2d66df35cc | Settings and the rest: 84 files judged, 56 same, 10/18 worse |
| Model catalog | Model discovery for `google` at a gateway asks the gateway, with the key in a header | **Rebuilt** | d4fa0562b9 | Model catalog: 17 files judged, 7 same, 2/8 worse |
| Model catalog | At a gateway, `anthropic` and `moonshot` list only their own models | **OPEN** | before this release: each provider lists only its own models, so a bare model name finds the right wire | Model catalog: 17 files judged, 7 same, 2/8 worse |
| Model catalog | After a move from a gateway back to the vendor, requests go to the vendor | **OPEN** | before this release: a stored model list is kept per address | Model catalog: 17 files judged, 7 same, 2/8 worse |
| Model catalog | A gateway's model list supplies window, output limit and modalities (12 commits) | **OPEN** | before this release: in this release's form | Model catalog: 17 files judged, 7 same, 2/8 worse |
| Model catalog | Downloaded grammars are found under a named profile | **Rebuilt** | dc5c9cfeef | Model catalog: 17 files judged, 7 same, 2/8 worse |
| Model catalog | A custom Gemini provider: thinking off and Gemini 2.5 budgets | **Known limit, next release** | only a provider of one's own; our `google` speaks chat completions | Model catalog: 17 files judged, 7 same, 2/8 worse |
| Model catalog | Bedrock or Gemini behind a list that states effort levels; two processes on one Mnemopi store; a rule file swapped for a symlink; memory of worker subagents | **Known limit, next release** | each is rare or small | Model catalog: 17 files judged, 7 same, 2/8 worse |
| Model catalog | Names of listed models; Kimi's "." placeholders; GPT-6.2 at proxies; stats; Mnemopi; natives; utils; thread; collaboration; VCS, VFS and walker | **Rebuilt** | present, partly in upstream's form | Model catalog: 17 files judged, 7 same, 2/8 worse |
| Model catalog | GPT at a `.local` gateway had no first-event limit | **Taken out by upstream** | 5 minutes now; `providers.streamFirstEventTimeoutSeconds: 0` restores it | Model catalog: 17 files judged, 7 same, 2/8 worse |
| Model catalog | `KIMI_API_KEY` for provider `moonshot` | **Taken out by upstream** | use `MOONSHOT_API_KEY` | Model catalog: 17 files judged, 7 same, 2/8 worse |
| Pull requests | Several reads of one pull request diff in one turn share one fetch | **OPEN** | before this release, if it is ready with the rest: one fetch for parallel reads | Tools (bash, read, edit, gh, LSP, search): 62 files judged, 42 same, 10/10 worse |
| Language servers | The answer of a code action, a failed rename or a timed-out rename names the files the server changed | **OPEN** | before this release: the answer lists each changed file | Tools (bash, read, edit, gh, LSP, search): 62 files judged, 42 same, 10/10 worse |
| Browser | Opening a second tab does not end the browser of the first | **Rebuilt** | baf6df7d7e | Browser and computer use: 11 files judged, 6 same, 1/4 worse |
| Browser | The user's own Chrome: a slow or cut attach is not taken as a refusal | **Known limit, next release** | only a person with omp's Chrome extension | Browser and computer use: 11 files judged, 6 same, 1/4 worse |
| Browser | Relay order around a reconnect | **Known limit, next release** | windows of milliseconds | Browser and computer use: 11 files judged, 6 same, 1/4 worse |
| Browser | Another user's browser; leases of the shared browser; one relay connection per start; the wrong tab after a restart of Chrome | **Rebuilt** | 4c53bc8c42 and upstream's form | Browser and computer use: 11 files judged, 6 same, 1/4 worse |
| Browser | In cmux and Tern, omp's own output during a browser run stays out of the run | **Known limit, next release** | only runs in omp's own thread | Browser and computer use: 11 files judged, 6 same, 1/4 worse |
| Terminal | `display.reduceMotion` and `--reduce-motion` | **Known limit, next release** | use `tui.motion: reduced` (was `on`) or `none` (was `strict`), `--motion` or `PI_MOTION` | Terminal drawing: 34 files judged, 31 same, 0/3 worse |
| Terminal | Keys in tmux; the event-loop watchdog; edits and writes after an abort | **Rebuilt** | packages/tui keys.ts; upstream's watchdog; 45161fe911 | Terminal drawing: 34 files judged, 31 same, 0/3 worse |
| Terminal | A tmux pane that nobody looks at draws its spinner once a second; a long Markdown preview lays out only its start | **Known limit, next release** | `tui.maxFps` or `tui.motion: none` helps | Terminal drawing: 34 files judged, 31 same, 0/3 worse |
| Eval | Python kernels end with their session; kernel environment; activity limits | **Rebuilt** | session/eval-runner.ts; `eval.envPassthrough.names` and `.prefixes`; the two-minute grace after a folder change is gone | Settings and the rest: 84 files judged, 56 same, 10/18 worse |

### Tests

The previous release has 985 test files with at least one test whose name this release no longer has. Each
was run against this release with its imports moved, and every file that was not wholly green was judged by
reading both sources, because a red case mostly means a moved name or an old mock. "Worse" counts files, not
losses, as met / not met by our deployments. The runs used an earlier head of this release; several repairs
named in the rows came later. The Tests cell names the area of a row; the Rust shell has no such run.

| Area | Files | Judged | Same, or changed on purpose | Worse, met by our deployments | Worse, not met | Open |
| --- | --- | --- | --- | --- | --- | --- |
| Sessions, turns, compaction, model choice | 344 | 280 | 219 | 28 | 33 | 0 |
| Subagents, tasks, revive, messages | 134 | 125 | 81 | 16 | 27 | 1 |
| Tools (bash, read, edit, gh, LSP, search) | 74 | 62 | 42 | 10 | 10 | 0 |
| Requests to the providers | 85 | 80 | 48 | 10 | 22 | 0 |
| The agent loop | 31 | 29 | 20 | 4 | 5 | 0 |
| Hindsight and Mnemopi | 50 | 36 | 24 | 0 | 12 | 0 |
| RPC, ACP, print mode | 27 | 25 | 21 | 0 | 4 | 0 |
| Model catalog | 18 | 17 | 7 | 2 | 8 | 0 |
| Settings and the rest | 93 | 84 | 56 | 10 | 18 | 0 |
| Shared helpers | 25 | 21 | 12 | 4 | 5 | 0 |
| Browser and computer use | 15 | 11 | 6 | 1 | 4 | 0 |
| Terminal drawing | 35 | 34 | 31 | 0 | 3 | 0 |
| Terminal screens | 35 | 32 | 29 | 0 | 3 | 0 |
| Statistics and collaboration | 19 | 14 | 12 | 1 | 1 | 0 |
| **All** | **985** | **850** | **608** | **86** | **155** | **1** |

### How the list was made

Each line comes from a review that read the previous release's tree and this release's tree, area by area.
Each line was then checked against this release's head `1b3dc4bb643e` by searching for the code or the
commit it names; where a review and that check disagree, the check decides. Old faults that the previous
release has as well are not listed: they are not losses.

To find candidates, every fork commit of the previous release was compared with this release by content:
the lines each commit added that are still in the previous release's tree were looked for in this
release's tree (at `78bb0a028755`), at the same path, or anywhere where this release has no file at that path.
The comparison cannot see a change that this release makes with other code, so its counts are an upper
bound on what is missing, and the lines above, not the counts, are the disposition.

Of the previous release's 3048 fork commits, 947 are carried in this release's code or in a rewritten form,
125 are in upstream 19.9.0, 178 were replaced inside the previous release itself, and
10 were left out by a recorded decision. For 1263 commits the comparison found less than half
of their lines, and for 525 commits between half and nine tenths (58.7% of all).
