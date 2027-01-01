Previous release commit: 0f5a4af00db31af9e44c5a8a2d4f4036d8a44d31

## What changes for you

- **`bash.seccompTracking` (Linux) is off by default,** unlike in v19.9.0, so `sudo` and other set-user-ID programs keep their rights as they do today. Turned on, it also records files that git, compilers and other static programs write, and such programs then lose their rights.

- Start of a role: first reply after 2.1 s (was 3.1), of a resumed session 3.7 s (was 5.6).

- Long session in RPC mode (52,606 steps): longest event-loop gap around the first prompt 1.7 s (was 7.4).

- **The first start after the update asks the gateway for its model list anew.** If that one request fails, omp uses the limits of its built-in catalog until it asks again, 30 minutes later at the latest. Opening `/model` can ask sooner.

- **When SIGTERM ends omp, it waits up to 7 seconds for session entries that are still being written,** and names each file whose last entries it could not store. With nothing to write it does not wait. A program that ends omp should give it at least that time.

- **A remote MCP server that goes away comes back by itself:** the first try after 15 seconds, then less often, at most every 5 minutes. After a long outage an idle session can need up to 5 minutes to notice. A server that never connected at the start stays away until `/mcp reconnect`.

- **`omp --restore` and `/restart` start only the subagents that somebody still waits for.** Before, each one that had been stopped or cleared started again and cost money.

- **When every model of a chain is limited, omp says so:** it names the model it waits for and the time, or the reason why no model can take the turn.

- **`sed` behaves as GNU sed 4.9.** `N~Mq` is still refused.

- **A provider behind a gateway offers the models that the gateway lists,** with the limits it states. The provider `google` still offers its whole catalog there.

- **The "Anthropic Console" login works on,** beside a subscription login of the same organization.

- **On the first start after the update each session writes its whole conversation to the provider's cache once,** because the system prompt and the tools have changed.

- **Long sessions in a terminal with `display.collapseCompacted` off start faster:** the chat draws about 1,000 older messages, and at most about 2,000 where only agents' cards started the turns (`display.historyReplayMessages`). Before, such a session drew its whole history. On a session of 325,891 entries the longest pause while the chat is drawn is 1.3 s (was 5.7 and 6.9).

- **A message that an extension shows no longer draws the whole chat again.** Before, the first one after a start cost about 8.5 s on a session of 325,891 entries, and each later one about 0.5 s. Unlike in v19.9.0, a group of them does not stop the terminal for minutes. Several of one kind in the same millisecond are all shown.

- **For extensions and RPC clients:** a displayed message sent with `deliverAs: "nextTurn"` and no `triggerTurn` to an idle session now comes with `message_start` and `message_end`, like every other message.

- **The `@` completion reads the last commits with `git`,** unlike in v19.9.0, where a clone with many pack files keeps a processor core busy for minutes at every start.

- **`read -t N < /dev/zero` and similar endless reads in the bash tool end at their limit.** Before, such a call stayed open for as long as omp ran, and its memory grew.

- **Known limit: a chain that goes from a model with a large window to one below the compaction threshold** (for example with `extendedContext` off) can fall back with a context that does not fit, because compaction is sized for the active model alone.

- **Known limit: OpenAI's own compaction** can run although a later fallback cannot read it, when a route of the chain gained its login after the first compaction.

- **In full screen (`tui.screen: fullscreen`) a long session is there sooner:** the session of 325,891 entries 52 s after the launch, against 69 s today with an extension that gave the full screen. Preliminary: the comparison on the released version gives the final figures.

- **Who goes back to `v18.18.6-sami.20261230-220904`** runs `/compact` once in each session that the new version has compacted with `snapcompact`.

## What became of the previous release

This release moves the fork from upstream 18.18.6 to upstream 19.9.0. The fork's changes were rebuilt on
19.9.0, not rebased, so few commits of the previous release (v18.18.6-sami.20261230-220904) are in this one
with their own patches. This list says, area by area, what became of what the previous release had.

Each line has one disposition:

- **Rebuilt**: this release has the behaviour, by the commit or code named.
- **Dropped by a ruling**: the maintainers decided to leave it out; the row says what takes its place.
- **Taken out by upstream**: upstream removed it, and the fork does not put it back.
- **Not used here**: none of our deployments uses it; the row says what happens if someone does.
- **Known limit, next release**: this release lacks it, and the next release brings it; the row gives the reason it can wait.

| Area | What the previous release had | Disposition | Where | Tests |
| --- | --- | --- | --- | --- |
| Session | History passes (prune, shake, smolscan) read history from before `/clear` | **Rebuilt** | `#readBoundaryId` stops at the `/clear` boundary (session-maintenance.ts) | Sessions, turns, compaction, model choice |
| Session | A thinking level picked between two fallback hops is restored at resume | **Rebuilt** | session-context.ts clears the saved level when a person picks one | Sessions, turns, compaction, model choice |
| Session | `display.historyReplayMessages`: a redraw does not build a whole long session at once | **Rebuilt** | same default of 1,000, also for running jobs; 276eb5602b: also in a session that agents' messages drive | Terminal screens |
| Session | `omp --continue` passes over a session whose owner cannot be found | **Rebuilt** | only a held lease counts as owned (`isSessionOwnedElsewhere`) | Sessions, turns, compaction, model choice |
| Session | Input that arrives during `/new`, a switch, a reload or `/clear` | **Rebuilt** | the input goes back to its sender (f4edd42855, dd32e1110a) | Sessions, turns, compaction, model choice |
| Session | GPT-6.2: no tool result is pruned while the sent prefix is kept | **Rebuilt** | 25e5be8457, 54e4d87d62 | Sessions, turns, compaction, model choice |
| Session | GPT-6.2 keeps its earlier reasoning and cache after an effort change before a restart, thinking off, or a plugin that alters a request | **Rebuilt** | 48f1a8c458 | Sessions, turns, compaction, model choice |
| Session | A plugin update changes a tool while the prompt cache is warm | **Dropped by a ruling** | the old declaration stays until the next compaction or an hour's pause, and the model is told | Sessions, turns, compaction, model choice |
| Session | A tool description that changes alone is told to the model | **Known limit, next release** | the new description arrives with the next compaction | Sessions, turns, compaction, model choice |
| Session | Held settings, the kept system prompt and append-only model context (about 65 commits) | **Dropped by a ruling** | this release uses upstream's form | Sessions, turns, compaction, model choice |
| Session | The short resume and its records (about 35 commits, with c710a2f742) | **Dropped by a ruling** | every open reads the whole session | Sessions, turns, compaction, model choice |
| Session | A turn that waits for a cooling model says so, with the model, the cause and the end | **Rebuilt** | e749351b47 | Sessions, turns, compaction, model choice |
| Session | A run that the usage check refuses under `retry.usageReservePolicy: fail-closed` gets the notice that names the model | **Known limit, next release** | the refusal shows only as the prompt's error | Sessions, turns, compaction, model choice |
| Session | A tool that a person switches off leaves the model's list at once, and a call to it says it is switched off | **Known limit, next release** | it stays in the list until the next new head; a call to it does not run, and the model reads "not found" | Sessions, turns, compaction, model choice |
| Session | The local summary is made anew at each compaction | **Known limit, next release** | it grows with each compaction up to its cap, and then each try is paid and thrown away; our roles use this method only as the last of four | Sessions, turns, compaction, model choice |
| Session | A run that no route may serve, or whose routes all cool too long, says why in a model-router notice | **Rebuilt** | 731fa731f4 | Sessions, turns, compaction, model choice |
| Session | What arrives while a provider compacts stays in the context, and a compaction the present model cannot read is not stored | **Rebuilt** | 2c3ba79b62 | Sessions, turns, compaction, model choice |
| Session | A compaction is written in a form that every model of the fallback chain can read | **Rebuilt** | 46b1dcc7a4, 2a12f13c02 | Sessions, turns, compaction, model choice |
| Session | OpenAI's own compaction runs only where every route of the chain can read it, also a route that gained its login later | **Known limit, next release** | the routes a run may go to leave out whether a login exists, so OpenAI's own compaction can run where a route that gained its login after the first compaction cannot read it | Sessions, turns, compaction, model choice |
| Session | The whole `snapcompact` archive reaches the model at a gateway | **Rebuilt** | 73f33da54e | Sessions, turns, compaction, model choice |
| Session | Esc stops a handoff; a run is not held by other sessions' writes | **Rebuilt** | other form: `/compact` claims the session at once, a handoff runs in the background, and a write waits only for its own file | Sessions, turns, compaction, model choice |
| Session | A turn without tools does not write Claude's cache again | **Known limit, next release** | 39 turns and about 61 dollars in three days on one host | Sessions, turns, compaction, model choice |
| Session | The context figure counts the newest answer | **Known limit, next release** | it decides none of 396,724 real requests differently | Sessions, turns, compaction, model choice |
| Session | A change of one entry is kept when a second program without a lease writes the whole session | **Known limit, next release** | e8b98f28 repairs it, first in line | Sessions, turns, compaction, model choice |
| Session | In plan, goal or vibe mode, a compaction in the middle of a run does not take the mode's instructions away | **Rebuilt** | c889d35538 | Sessions, turns, compaction, model choice |
| Session | A session compacts early enough for the smallest model of its fallback chain | **Known limit, next release** | compaction is sized for the active model alone, not for the smallest window of the chain, so a fallback to a smaller window can get a context that does not fit | Sessions, turns, compaction, model choice |
| Session | A saved session whose provider no longer exists goes on with the same model at another provider | **Rebuilt** | other form: c1ab852d99: print, RPC and a revived subagent go on with the same model at the provider that its fallback chain names; the terminal warns and takes the default model | Sessions, turns, compaction, model choice |
| Session | Pictures that a model never gets do not count against its window | **Known limit, next release** | a text-only model compacts too early in a session with many pictures | Sessions, turns, compaction, model choice |
| Session | A fork at the newest message keeps tool output shortened that was shortened before | **Known limit, next release** | the fork reads the full output again: more context, and one full cache write | Sessions, turns, compaction, model choice |
| Session | A queued message that is taken back while it is prepared leaves no model or thinking level behind | **Known limit, next release** | the model or level that an extension set for it stays | Sessions, turns, compaction, model choice |
| Session | A prompt that arrives while a background `/handoff` is written waits for it | **Known limit, next release** | it runs on the whole old history | Sessions, turns, compaction, model choice |
| Session | A new message with many pictures keeps all that the model takes | **Known limit, next release** | it can lose its first pictures on models that take 10 or 20; `images.evictionStep: 0` avoids it | Sessions, turns, compaction, model choice |
| Session | A failed store write while omp leaves a cooling model does not end the turn | **Known limit, next release** | the turn ends with the error | Sessions, turns, compaction, model choice |
| Session | The picture of a message that was taken back is removed | **Known limit, next release** | it stays in the session's folder | Sessions, turns, compaction, model choice |
| Session | A delete on MySQL and MariaDB locks only the rows of its own session | **Not used here** | a delete can hold every other session's rows until it ends | Sessions, turns, compaction, model choice |
| Session | A session's flush reports only its own failed writes, and a long wait for the store is in the log | **Rebuilt** | 73474300b9 | Sessions, turns, compaction, model choice |
| Session store | `OMP_SESSION_STORAGE=module` (a session store loaded from a JavaScript module) | **Not used here** | no deployment sets it; this release accepts only `file` and `sql` and stops at start on any other value | Sessions, turns, compaction, model choice |
| Session store | MySQL/MariaDB `FORCE INDEX (PRIMARY)` on four parts statements (5fcd52596c, 03c2f4e108) | **Not used here** | our session stores are PostgreSQL; the MySQL dialect stays, without these hints | Sessions, turns, compaction, model choice |
| Session store | At exit, the writes that other sessions still have queued are stored | **Rebuilt** | 20f05e84fb: omp waits up to 7 seconds for them, and names each file whose write it could not store | Sessions, turns, compaction, model choice |
| Model providers | A 429 on the limited model is handed to the fallback chain after one request | **Rebuilt** | 329944fd67 | Requests to the providers |
| Model providers | Claude prompt-cache checkpoints kept when a run returns from another model | **Rebuilt** | 46096f95d0, b33fb454, f362bad3 | Requests to the providers |
| Model providers | `stream_options` sent only to OpenAI's own endpoint | **Rebuilt** | 6b9396e356 | Requests to the providers |
| Model providers | "Credit balance too low" waited out instead of ending the run | **Rebuilt** | 008feb62b2 | Requests to the providers |
| Model providers | Redacted reasoning and the fallback mark kept behind a gateway | **Rebuilt** | 403b559368 | Requests to the providers |
| Model providers | A `cyber_policy` refusal: one send, the walk past OpenAI for turns, advisors, compactions, images and speech | **Rebuilt** | c552bbfea5, 7aebd1055d, ca5ba4fa75, e6bd253ee4 | Requests to the providers |
| Model providers | The same walk for judgments, eval `completion()`, web search, titles, commit messages and Mnemopi calls | **Rebuilt** | 8e15b50fd4 | Requests to the providers |
| Model providers | A key command that fails once is waited out and read again | **Rebuilt** | 08dcdf5a48 | Requests to the providers |
| Model providers | `providers.anthropic.serverSideFallbackModels` | **Rebuilt** | e28e4c0205 | Requests to the providers |
| Model providers | A stored Anthropic Console login is kept beside a subscription login of the same organization | **Rebuilt** | 7de4f9d871 | Requests to the providers |
| Model providers | Signing in and running with an Anthropic Console login (API billing) | **Rebuilt** | 5d7842a290 | Requests to the providers |
| Model providers | Google's API gets the model id that its endpoint listed | **Rebuilt** | c711faa956 | Requests to the providers |
| Model providers | `OPENAI_BASE_URL` and `ANTHROPIC_BASE_URL` move every request that sends the vendor's key | **Rebuilt** | 2a725a161f | Requests to the providers |
| Model providers | Thinking level `auto` does not pay for the whole cache at each level change | **Rebuilt** | 359cf76ba3 | Requests to the providers |
| Model providers | Signed thinking of another Claude model is not sent after a switch | **Known limit, next release** | at most 1.9% of the input | Requests to the providers |
| Model providers | A provider's own repeat asks the call guard again | **Known limit, next release** | the call guard still holds each turn | Requests to the providers |
| Model providers | The Claude estimate leaves out thinking that is not sent | **Known limit, next release** | the estimate is too high, never too low, until the next reply | Requests to the providers |
| Model providers | When the whole gateway is down, a turn waits as long as before | **Known limit, next release** | GPT first: 110 s against 110 to 316 s; Claude first: 340 s against 397 to 637 s | Requests to the providers |
| Model providers | Claude's cache is kept warm at a gateway | **Known limit, next release** | 18 refreshes in 7 days on all our hosts, about 45 dollars a week | Requests to the providers |
| Model providers | `/btw` and other side requests wait while the model cools | **Known limit, next release** | only that one answer is lost | Requests to the providers |
| Model providers | After a restart, omp remembers that an endpoint refused strict tools, `cache_control` or replayed thinking | **Known limit, next release** | the first request after a restart is refused once more, then sent again without that part | Requests to the providers |
| Model providers | The provider Factory Droid | **Taken out by upstream** | sign in to another provider; saved sessions of it start with the default model | Requests to the providers |
| Model providers | After a stopped answer, the last hidden note keeps its place in the next request | **Known limit, next release** | what follows it is written to Claude's cache again, once | Requests to the providers |
| Model providers | omp says that an auth broker is too old to record a removed login | **Known limit, next release** | the message is gone | Requests to the providers |
| Agent loop | A handoff on Claude reads the run's cached prompt (no `tool_choice: none`) | **Rebuilt** | 183906aa77 | The agent loop |
| Agent loop | `/pause` holds every model request of the process | **Rebuilt** | 0f3cf81740, 15065f8ce2, aa5c803a8b | The agent loop |
| Agent loop | `/pause` with Bedrock or Vertex after a very long pause, and tool results of GitLab Duo or Cursor | **Known limit, next release** | two rare cases | The agent loop |
| Agent loop | Span attributes `omp.gen_ai.provider.id`, `omp.gen_ai.auth.kind` and the 5-minute/1-hour cache-write split | **Rebuilt** | a4f5bf0279 | The agent loop |
| Agent loop | A per-call extension message keeps its cache breakpoint | **Rebuilt** | 3eb6e08dee | The agent loop |
| Agent loop | A turn cut at its output limit keeps its tool choice when sent again | **Known limit, next release** | seen in no real run | The agent loop |
| Agent loop | JSON nested tens of thousands of levels deep in tool calls and frames | **Known limit, next release** | no real case is known; with secrets on, such a call fails and does not go out unmasked | The agent loop |
| Subagents | Closing one ACP session ends only its own agent tree | **Rebuilt** | 3972329dd3 | Subagents, tasks, revive, messages |
| Subagents | Unknown fields at every depth stay in a subagent's report | **Rebuilt** | 1c9a031c09 | Subagents, tasks, revive, messages |
| Subagents | `/restart` and `omp --restore` read only the head and tail of each subagent transcript | **Rebuilt** | f73a123427, f18eb77ab3 | Subagents, tasks, revive, messages |
| Subagents | An isolated run waits for a release under way before its worktree is removed | **Rebuilt** | a95a5a8e82 | Subagents, tasks, revive, messages |
| Subagents | Work in a separate checkout is kept when its agent is removed | **Rebuilt** | other form: the hook runs after the park, and a second run on the same place is refused | Subagents, tasks, revive, messages |
| Subagents | A revived subagent masks the secrets of the project its root moved to | **Rebuilt** | 8e6840969e | Subagents, tasks, revive, messages |
| Subagents | After a restart, a finished subagent of a SQL or Redis session store names its output and patches | **Rebuilt** | 967c1e81ff | Subagents, tasks, revive, messages |
| Subagents | A message to a subagent whose transcript is open in another window is refused | **Known limit, next release** | rare: two windows on one session tree | Subagents, tasks, revive, messages |
| Subagents | A message to a parked agent returns at once | **Rebuilt** | 51daed5abe: the send answers within one second, and a delivery that fails later is told to the sender | Subagents, tasks, revive, messages |
| Subagents | Marks of sent messages | **Rebuilt** | this release never drops them, so no answer goes out twice | Subagents, tasks, revive, messages |
| Subagents | The list of parked agents is built once per session tree | **Rebuilt** | one scan for each tree, again only when an agent of that scan is gone | Subagents, tasks, revive, messages |
| Subagents | The first `history://` read after a start does not wait for all earlier subagents | **Known limit, next release** | about 12 ms for each earlier subagent | Subagents, tasks, revive, messages |
| Subagents | A subagent that waits for a free slot is reported as queued | **Rebuilt** | f7a23bab6a | Subagents, tasks, revive, messages |
| Subagents | The log says why a message to an agent waits | **Known limit, next release** | no message is lost | Subagents, tasks, revive, messages |
| Subagents | The consult of an earlier session (`/seance`, agent `seance`, `sourceSession`) | **Dropped by a ruling** | removed; `session://` and `history://` remain | Subagents, tasks, revive, messages |
| Subagents | After a restart, the background subagents of a foreground subagent go on too, and an agent whose subagent had finished before a second crash is told | **Known limit, next release** | after `omp --restore` such subagents stay stopped, and nobody is told | Subagents, tasks, revive, messages |
| Subagents | A subagent brought back from its stored session keeps its model, its time limit and the tools an eval `agent()` call gave it | **Known limit, next release** | its role is resolved again: with unchanged settings the model is the same. A revived subagent has no `task.maxRuntimeMs` until it is started anew | Subagents, tasks, revive, messages |
| Subagents | A Vibe worker that starts while a fallback model serves its director gets the model the director asked for | **Known limit, next release** | the worker keeps the fallback model until it is started anew | Subagents, tasks, revive, messages |
| Subagents | The jobs of a subagent whose parent has ended stay in the main list | **Known limit, next release** | they leave the list, and its message counts as a stranger's | Subagents, tasks, revive, messages |
| Subagents | A follow-up answer without the fixed result form is marked | **Taken out by upstream** | upstream lets such an answer stand | Subagents, tasks, revive, messages |
| Subagents | Finished background subagents give back their recent output and prompt | **Known limit, next release** | they stay in memory | Subagents, tasks, revive, messages |
| Subagents | A released agent's mailbox goes with it | **Known limit, next release** | an agent that takes the name later finds the old mail | Subagents, tasks, revive, messages |
| Subagents | omp starts only the threads for subagents that an answer needs | **Known limit, next release** | it can start more than needed | Subagents, tasks, revive, messages |
| Subagents | A subagent of another directory that is brought back gets that directory's extensions | **Known limit, next release** | it gets the main session's extensions | Subagents, tasks, revive, messages |
| RPC and SDKs | Entry patches in the Rust, Go and Python RPC clients | **Dropped by a ruling** | the clients listed `entry_patch` records as entries; docs/rpc.md says what a client does with them | RPC, ACP, print mode |
| RPC and SDKs | RPC result codes, `agentInvoked`, the prompt's own result, the output spool, commands during startup, the promise of `pi.sendMessage` | **Rebuilt** | ef13f7609c, 069dbe48b1, 20f3ea2821, 4aa7a9075b | RPC, ACP, print mode |
| RPC and SDKs | Events `user_wait_start` and `user_wait_end` | **Not used here** | our agent daemon lists the names and does nothing with them | RPC, ACP, print mode |
| RPC and SDKs | The SDKs read `get_tree` of a long session | **Known limit, next release** | `get_entries` works, and none of our programs calls `get_tree` | RPC, ACP, print mode |
| RPC and SDKs | `/live on\|off\|status` typed in RPC mode | **Rebuilt** | 97fd8792cc | RPC, ACP, print mode |
| RPC and SDKs | `steer_subagent` to a subagent between two of its turns waits for the next turn | **Known limit, next release** | the message starts a turn at once; right after a spawn the assignment can fail as "busy" | RPC, ACP, print mode |
| RPC and SDKs | A host is told that a session is settled only when no subagent or background job can wake it | **Known limit, next release** | `isSettled` and `session_settled` count the session's own runs and queue; a host that stops the process on them loses the result of a subagent still at work | RPC, ACP, print mode |
| RPC and SDKs | An ACP client takes the turns that the agent starts itself, and its ID of a message is kept in the stored row | **Dropped by a ruling** | deferred to the next release by decision (c3d3ff1edf, d9ab4264db); a client sees the turns it starts, and a stored row has no ID of the client's | RPC, ACP, print mode |
| RPC and SDKs | `auto_retry_end` names the kind of failure and when the provider serves again (`kind`, `resetAtMs`) | **Known limit, next release** | the event has neither field; the error text is there | RPC, ACP, print mode |
| Live | `/live` over OpenAI's API (`live.provider: openai`, `OMP_LIVE_PROVIDER`) | **Rebuilt** | 372202f402 | Settings and the rest |
| Extensions | Extension API `ctx.backgroundToolCall` | **Not used here** | none of our extensions calls it; an extension that calls it gets a `TypeError` | Settings and the rest |
| Extensions | Take back tagged input and cards; skills of a late extension; paths with `?`; an interrupted reinstall; a relayed command's origin | **Rebuilt** | in this release's own form | Settings and the rest |
| Extensions | Scopes on bare extension paths | **Taken out by upstream** | this release has no scopes on paths, so nothing can be misread | Settings and the rest |
| Extensions | Extension model calls: failure record and cooldown; a withdrawn queue read at each use | **Rebuilt** | extensibility/extensions/model-api.ts, extensions/runner.ts | Settings and the rest |
| Extensions | `replaceSystemPromptPrefix`: an extension's system prompt replaces the old one on models that keep every earlier instruction | **Rebuilt** | e045ad4012, fcac09681c (merges bf87b830d5, 7d740bacac) | Settings and the rest |
| Extensions | A `before_provider_request` hook cannot put reasoning from before a replaced system prompt into a GPT-6.2 request | **Known limit, next release** | such a request is not refused; no extension that we know does it | Settings and the rest |
| Extensions | A tagged message of an extension never goes out with a tool call still forced | **Known limit, next release** | it can get a tool call as its answer | Settings and the rest |
| Extensions | A model that an extension registers again is counted by its new rules | **Known limit, next release** | the output limit is right (d6bbf260c3); the count of its thinking follows the first registration | Settings and the rest |
| Extensions | A model that an extension's message names is known to a `task` call in the same answer | **Known limit, next release** | it is known from the next turn on; only with `providers.openaiLiveSteering`, off by default | Settings and the rest |
| Commands | `omp gc`, `--session-id`, `--resume`, `--resume-in-cwd`, `/btw`, `/retry` and `--restore` without a repeated tool | **Rebuilt** | present; blobs and archive stay off by default | Settings and the rest |
| Commands | `/extended-context`, `/compact` without a usable method | **Rebuilt** | upstream changes only the session; `/compact` adds `soft` | Settings and the rest |
| Commands | `/reload-plugins` | **Taken out by upstream** | now `/reload keep` | Settings and the rest |
| Commands | `gh` and `glab` run by omp see the environment of each run | **Rebuilt** | 69afd4ab57 | Tools (bash, read, edit, gh, LSP, search) |
| Commands | A hex name of 41 to 64 digits in `git` gets a clear error | **Known limit, next release** | the error is unclear; nothing else changes | Tools (bash, read, edit, gh, LSP, search) |
| Commands | A `/btw` question right after a change of `AGENTS.md`, rules or settings is answered by the new text | **Known limit, next release** | it is answered by the old text; the main conversation has the notice | Settings and the rest |
| Commands | `omp session pack` and `unpack` work in pieces | **Known limit, next release** | the whole archive is held in memory: about 1 GB for the largest sessions in files | Settings and the rest |
| Commands | An archived session is restored to a disk without hard links, such as exFAT | **Known limit, next release** | the restore is refused and the archive is kept, so nothing is lost | Settings and the rest |
| Commands | `/compact` keeps the order of methods it started with | **Rebuilt** | c86176f6a2 | Settings and the rest |
| Secrets | Masking of the store, titles, recaps, `/btw`, output files, collaboration and shares; a symlink in place of a private directory | **Rebuilt** | all callers present | Settings and the rest |
| Secrets | The token's hash in the recall record | **Rebuilt** | never written; old records are only read | Settings and the rest |
| Services | The project service broker (15 commits) | **Taken out by upstream** | replaced by upstream's daemon; services that the previous release started stay running and `omp ps` does not show them, so stop them before the update | Settings and the rest |
| Services | An abandoned browser run no longer blocks later ones | **Rebuilt** | upstream discards its runtime | Settings and the rest |
| Services | Processes left after a stop (a Chromium helper, an aborted `ssh://` transfer); two workers writing the image index; memory of a stopped worker | **Known limit, next release** | each is rare or small | Settings and the rest |
| Memory | Hindsight in mode `last-turn` keeps its place over a resume | **Known limit, next release** | mode `append`, which we use, is whole | Hindsight and Mnemopi |
| Memory | The first recall of a resumed session reads only the newest turns that its query keeps | **Rebuilt** | other form: f4a4cc7a67: it reads back from the newest message and stops once the query is decided | Hindsight and Mnemopi |
| Memory | A resumed Mnemopi session says after a compaction too that a memory was deleted or changed | **Known limit, next release** | it says so once; after a compaction the model can take the memory for current again | Hindsight and Mnemopi |
| Memory | A session switch that fails late does not store the conversation in Hindsight again | **Known limit, next release** | the whole conversation is stored once more | Hindsight and Mnemopi |
| Errors and cost | Images past the provider's limit; empty failed turns after a prune; usage counted twice; a card stored twice; side requests; one shown error text | **Rebuilt** | present, partly in upstream's form | Settings and the rest |
| Errors and cost | Tokens of withdrawn tools are counted | **Rebuilt** | session/context-usage.ts | Settings and the rest |
| Errors and cost | Display text kept out of error decisions | **Known limit, next release** | a fault only with a home folder or log path that reads like an error message | Settings and the rest |
| Shell | The bash/zsh engine and its builtins | **Rebuilt** | 9c11b9f187 takes the fork's shell, builtins and native crates onto 19.9.0 from the fork's other line (0937feb22a); 181 of the 182 files in their tests directories at 0f5a4af0 are here, 114 byte for byte; changes made only on the previous release's line are the rows below | no test run cited |
| Shell | A timeout in a later minimizer segment ends the command's own jobs | **Rebuilt** | 243a883323 | no test run cited |
| Shell | `read`, `mapfile` and `select` keep no memory for endless input | **Rebuilt** | 254f36867d, 5ee9401ec5 | no test run cited |
| Shell | `sed` matches GNU sed 4.9 at file ends, range ends, with `-u` and on non-UTF-8 input, and reports bad ranges, steps and escapes | **Rebuilt** | 8bf5bcdf32 | no test run cited |
| Shell | `terminate` keeps its waits to their bounds by the clock and leaves no member of the process group running | **Rebuilt** | bbe37b2170, 5ee9401ec5 | no test run cited |
| Shell | A command's last output | **Rebuilt** | crates/shell/src/shell.rs, `next_read` | no test run cited |
| Bash tool | Return at once with `async`, the `cwd` argument, the private-path list off the main thread | **Rebuilt** | 4884dcc204, 9d6624ffb8, dbc2ffe78d | Tools (bash, read, edit, gh, LSP, search) |
| Bash tool | Settings `bash.autoBackground.*` and `async.enabled` | **Taken out by upstream** | upstream 18.18.6 defined them; upstream 19.9.0 has neither | Tools (bash, read, edit, gh, LSP, search) |
| Bash tool | `git worktree add` again on a path where the first try was killed | **Rebuilt** | 3d012181a0 | Tools (bash, read, edit, gh, LSP, search) |
| Bash tool | `worktree.lockReason`: a worktree that `git worktree add` makes in `bash` is locked | **Not used here** | the setting is ignored; a `git worktree prune` from a machine that does not see the folder removes the registration | Tools (bash, read, edit, gh, LSP, search) |
| Bash tool | An unchanged `.envrc` is not run again at each `bash` call with direnv 2.32 | **Known limit, next release** | it runs again with that version; newer versions of direnv are not affected | Tools (bash, read, edit, gh, LSP, search) |
| Bash tool | `async.maxJobs: 0` means no limit | **Rebuilt** | 0eb5ac80b7 | Tools (bash, read, edit, gh, LSP, search) |
| MCP and configuration | Lazy MCP servers (`lazy: true`) | **Rebuilt** | 554a93d6be, 1dbb06e50c | Settings and the rest |
| MCP and configuration | A `models.yml` that fails to load keeps the last good one | **Rebuilt** | `#lastLoadedModelsConfig` in config/model-registry.ts | Settings and the rest |
| MCP and configuration | `gateway: litellm` providers in models.yml | **Rebuilt** | 5f21bee0fa, 2d66df35cc | Settings and the rest |
| MCP and configuration | A remote MCP server that is lost for longer comes back by itself | **Rebuilt** | cced500682: a quiet attempt after 15 seconds, the pause doubled up to 5 minutes; a server whose start ran out of time gets one try only, and after a long outage its return can take up to 5 minutes to be noticed | Settings and the rest |
| MCP and configuration | `retry.usageReserveConfirmTimeout` | **Not used here** | the setting is ignored, and the question waits until somebody answers it, as it does by default in the previous release | Settings and the rest |
| MCP and configuration | Settings of Claude Code or Codex named in `enabledProviders` are read in every mode | **Taken out by upstream** | no mode reads those user folders now; the terminal offers once to copy them | Settings and the rest |
| Model catalog | Model discovery for `google` at a gateway asks the gateway, with the key in a header | **Rebuilt** | d4fa0562b9 | Model catalog |
| Model catalog | At a gateway, `anthropic` and `moonshot` list only their own models | **Rebuilt** | 520114826e, 8bfa4b9f0e | Model catalog |
| Model catalog | After a move from a gateway back to the vendor, requests go to the vendor | **Rebuilt** | 520114826e, 8bfa4b9f0e | Model catalog |
| Model catalog | A gateway's model list supplies window, output limit and modalities (12 commits) | **Rebuilt** | 520114826e, 8bfa4b9f0e | Model catalog |
| Model catalog | Downloaded grammars are found under a named profile | **Rebuilt** | dc5c9cfeef | Model catalog |
| Model catalog | A custom Gemini provider: thinking off and Gemini 2.5 budgets | **Known limit, next release** | only a provider of one's own; our `google` speaks chat completions | Model catalog |
| Model catalog | Bedrock or Gemini behind a list that states effort levels; two processes on one Mnemopi store; a rule file swapped for a symlink; memory of worker subagents | **Known limit, next release** | each is rare or small | Model catalog |
| Model catalog | Names of listed models; Kimi's "." placeholders; GPT-6.2 at proxies; stats; Mnemopi; natives; utils; thread; collaboration; VCS, VFS and walker | **Rebuilt** | present, partly in upstream's form | Model catalog |
| Model catalog | GPT at a `.local` gateway had no first-event limit | **Taken out by upstream** | 5 minutes now; `providers.streamFirstEventTimeoutSeconds: 0` restores it | Model catalog |
| Model catalog | `KIMI_API_KEY` for provider `moonshot` | **Taken out by upstream** | use `MOONSHOT_API_KEY` | Model catalog |
| Model catalog | At a gateway, `google` lists only its own models | **Known limit, next release** | a gateway that lists its models in OpenAI's form is not read for `google`, so its whole catalog is offered, nearly as before | Model catalog |
| Model catalog | The model list of a gateway stored by the previous release is used at the first start | **Known limit, next release** | the first start asks for the list anew; if that request fails, the built-in limits hold for up to 30 minutes | Model catalog |
| Model catalog | A change of only the output limit or the thinking levels in a provider's list reaches the running session | **Rebuilt** | b3e0fe9ad8 | Model catalog |
| Pull requests | Several reads of one pull request diff in one turn share one fetch | **Rebuilt** | d058a26d59, 71ae97edb4 | Tools (bash, read, edit, gh, LSP, search) |
| Language servers | The answer of a code action, a failed rename or a timed-out rename names the files the server changed | **Rebuilt** | ab8d24b509 | Tools (bash, read, edit, gh, LSP, search) |
| Browser | Opening a second tab does not end the browser of the first | **Rebuilt** | baf6df7d7e | Browser and computer use |
| Browser | The user's own Chrome: a slow or cut attach is not taken as a refusal | **Known limit, next release** | only a person with omp's Chrome extension | Browser and computer use |
| Browser | Relay order around a reconnect | **Known limit, next release** | windows of milliseconds | Browser and computer use |
| Browser | Another user's browser; leases of the shared browser; one relay connection per start; the wrong tab after a restart of Chrome | **Rebuilt** | 4c53bc8c42 and upstream's form | Browser and computer use |
| Browser | In cmux and Tern, omp's own output during a browser run stays out of the run | **Known limit, next release** | only runs in omp's own thread | Browser and computer use |
| Terminal | `display.reduceMotion` and `--reduce-motion` | **Known limit, next release** | use `tui.motion: reduced` (was `on`) or `none` (was `strict`), `--motion` or `PI_MOTION` | Terminal drawing |
| Terminal | Keys in tmux; the event-loop watchdog, which reports every late tick; edits and writes after an abort | **Rebuilt** | packages/tui keys.ts; upstream's watchdog with f77b59cc9e; 45161fe911 | Terminal drawing |
| Terminal | A tmux pane that nobody looks at draws its spinner once a second; a long Markdown preview lays out only its start | **Known limit, next release** | `tui.maxFps` or `tui.motion: none` helps | Terminal drawing |
| Terminal | The first drawing of a long transcript is spread over frames, so it does not hold input | **Dropped by a ruling** | deferred to the next release (03959dedee), with two more changes of the first drawing: d11da568ea appends entries that arrive meanwhile, and 1bd0b595 does not build the index of tool cards again after each removed block. 276eb5602b draws far fewer old messages instead: on the longest session measured, the longest block is about 1.2-1.3 s, under our 3 s limit (the previous release: 5.7-6.9 s). Spread over frames, the first drawing lost rows not yet in scrollback on SIGTERM, and a resize then damaged a short stretch | Terminal drawing |
| Terminal | The cache display is right with GitLab Duo models and after a change of the Kimi format | **Known limit, next release** | it is wrong for these two; requests are not affected | Terminal drawing |
| Terminal | A background job that ends during a compaction leaves the screen | **Known limit, next release** | it can stay on the screen as running | Terminal drawing |
| Terminal | A failed turn stored by the previous release shows its short error text | **Known limit, next release** | it shows the provider's raw text | Terminal drawing |
| Eval | Python kernels end with their session; kernel environment; activity limits | **Rebuilt** | session/eval-runner.ts; `eval.envPassthrough.names` and `.prefixes`; the two-minute grace after a folder change is gone | Settings and the rest |

### Changes you may notice

- With no `contextWindow` for the model in `models.yml` and `extendedContext` off, `openai/gpt-6.2-sol` and `openai/gpt-6.2-astra` start at 272,000 tokens, the threshold of OpenAI's long-context price. Set `contextWindow` under `modelOverrides` (our deployments use 915,000) or `extendedContext: true` for a larger window.
- A subagent brought back from its stored session has no `task.maxRuntimeMs` until it is started anew.

### Tests

The previous release has 985 test files with at least one test whose name this release no longer has. Each
was run against this release with its imports moved, and every file that was not wholly green was judged by
reading both sources, because a red case mostly means a moved name or an old mock. "Worse" counts files, not
losses, as met / not met by our deployments. The runs used an earlier head of this release; several repairs
named in the rows came later. The Tests cell of a row names its area in this table; the Rust shell has no such run.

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
Each line was then checked against the head of the release's join, `10318fe520b8`, by searching for the code
or the commit it names; where a review and that check disagree, the check decides. That head is the base of
this release: the first parent of this release's commit is that head, or a commit on it that changes only
`.github`. Old faults that the previous release has as well are not listed: they are not losses.

To find candidates, every fork commit of the previous release was compared with this release by content:
the lines each commit added that are still in the previous release's tree were looked for in this
release's tree (at `78bb0a028755`), at the same path, or anywhere where this release has no file at that path.
The comparison cannot see a change that this release makes with other code, so its counts are an upper
bound on what is missing, and the lines above, not the counts, are the disposition.

Of the previous release's 3048 fork commits, 947 are carried in this release's code or in a rewritten form,
125 are in upstream 19.9.0, 178 were replaced inside the previous release itself, and
10 were left out by a recorded decision. For 1263 commits the comparison found less than half
of their lines, and for 525 commits between half and nine tenths (58.7% of all).
