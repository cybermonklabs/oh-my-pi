/**
 * The census of the requests an {@link AgentSession} sends to a provider.
 *
 * Every request takes what it sends from the session's request builder (`AgentSession.#requestConversation`), which
 * binds it to the conversation the session publishes: the builder issues a ticket for each request it lets through,
 * and the ticket records the session's stale marks, its count of committed transitions, and the leaf and branch
 * selection it was built from ({@link SessionRequestBinding}). After a committed transition (`/tree`, a checkpoint
 * rewind, a switch, a handoff) failed to install its context, the live history lacks what the journal holds, and the
 * builder rebuilds it from the journal or refuses with the cause; while a switch target is staged and unpublished it
 * issues no ticket.
 *
 * Every provider call of the session goes out through one send point (`provider-send.ts`), which takes the ticket as
 * a required parameter and checks it as the last step before the request leaves: a dispatch hold inside the `/pause`
 * gate that the transport reads in the step that sends, after every payload hook. The main loop's calls carry their
 * run's `model-call` ticket, the side requests, the advisors' requests and the prompt-cache warmer's replays carry
 * theirs through the session's stream wrappers, and the requests whose transport the session does not own
 * (judgments, titles, compactions' own requests) pass the ticket's hold. A ticket that no longer binds the
 * conversation, because a transition committed after it was issued, is refused ({@link StaleRequestError}): nothing is
 * sent, and the caller builds once more from the committed conversation. A call without a ticket the builder issued
 * is a path that built its own request: it is refused before anything is sent, in production as in tests
 * ({@link SessionRequestCensusError}). A request that carries no conversation text names itself in
 * {@link NO_CONVERSATION_REQUESTS} instead.
 *
 * Where the probe is read: a built-in transport reads it in the step that puts the request on the wire. A custom API
 * an extension registers runs code this module cannot see into, so unless it opts in (`readsDispatchHoldAtWire`,
 * and then it reads the probe at its own wire) the probe is read synchronously as the last step this code controls:
 * right before the request goes to the extension's stream function, after the `/pause` hold, after every payload hook
 * this code runs and after every await. A refused request never reaches the extension's function.
 */

/**
 * What a path's request is built from, and so what the builder does while the session is stale:
 * - `turn`: a run the path starts snapshots the live history; the builder rebuilds it from the journal first (an
 *   agent already streaming refuses with `AgentBusyError`, as a run start does). The run's calls take `model-call`
 *   tickets.
 * - `run`: a request that sends a history captured before it (a model call of a run in flight, which captured it
 *   when the run started; a warm replay of an earlier request; an advisor's reviews of the primary's turns): refused.
 * - `side`: a request outside the agent loop that sends the live history: rebuilt from the journal first, refused
 *   while a run streams on it.
 * - `journal`: a request built from the journal's entries, never from the live history: no rebuild needed.
 */
export type SessionRequestSource = "turn" | "run" | "side" | "journal";

/**
 * Every path by which a session sends a provider request, by name: what its request is built from (`source`), what it
 * sends, and where a stale refusal of its send reaches the user (`refused`): after a refusal a caller builds once more
 * from the committed conversation, and a second refusal goes to that surface.
 */
export const SESSION_REQUEST_PATHS = {
	prompt: {
		source: "turn",
		sends: "a prompt's run: the live history",
		refused: "the builder's refusal rejects the run's start with the cause; nothing is sent",
	},
	continuation: {
		source: "turn",
		sends: "a continuation's run (`Agent.continue`): the live history",
		refused: "the builder's refusal rejects the run's start with the cause; nothing is sent",
	},
	"irc-wake": {
		source: "turn",
		sends: "an IRC wake's run: the live history",
		refused: "the builder's refusal rejects the run's start with the cause; nothing is sent",
	},
	"idle-delivery": {
		source: "turn",
		sends: "the run an idle yield-queue delivery starts: the live history",
		refused: "the builder's refusal rejects the run's start with the cause; nothing is sent",
	},
	"custom-message": {
		source: "turn",
		sends: "the run a custom message with `triggerTurn` starts: the live history",
		refused: "the builder's refusal rejects the run's start with the cause; nothing is sent",
	},
	resume: {
		source: "turn",
		sends: "a resume's runs: the live history, read before the resume",
		refused: "the builder's refusal rejects the run's start with the cause; nothing is sent",
	},
	"model-call": {
		source: "run",
		sends: "each model call of a run: the history the run took at its start",
		refused:
			"a prompt builds once more from the committed conversation and dispatches again; a second refusal, and a refusal of a run no prompt dispatched, ends the turn with the refusal as its error, cause included",
	},
	"cache-warm": {
		source: "run",
		sends: "a prompt-cache warm replay of the main loop's latest request: the history that request sent",
		refused: "the replay is dropped, and the warmer stops for this arm",
	},
	advisor: {
		source: "run",
		sends: "an advisor's request: the primary history its reviews captured at the primary's turn boundaries",
		refused:
			"the review fails with the cause on the advisor's status; the advisor's next read at a primary turn boundary is the rebuild",
	},
	"ttsr-judgment": {
		source: "run",
		sends: "a TTSR rule judgment of a run's latest output",
		refused: "the rule check is skipped with a log line: a rule check is not output the user asked for",
	},
	ephemeral: {
		source: "side",
		sends: "a side turn (`/btw`, `/omfg`, a composer prediction): the live history",
		refused: "built once more from the committed conversation; a second refusal is the side turn's error",
	},
	handoff: {
		source: "side",
		sends: "a handoff document request: the live history",
		refused: "built once more from the committed conversation; a second refusal is the handoff's error",
	},
	"prewalk-classifier": {
		source: "side",
		sends: "the auto-prewalk classifier's judgment: the live history's latest request and reply",
		refused:
			"built once more from the committed conversation; a second refusal rejects the judgment, which the prewalk takes as no judgment",
	},
	"title-drift": {
		source: "side",
		sends: "the title-drift judgment: the live history's latest turns",
		refused: "built once more from the committed conversation; a second refusal drops the check with a log line",
	},
	"replan-title": {
		source: "side",
		sends: "a title request from the conversation (`/rename`, a deferred or refreshed title): the live history",
		refused:
			"built once more from the committed conversation; a second refusal: `/rename` reports the cause, a deferred or refreshed title is dropped with a log line",
	},
	"autolearn-capture": {
		source: "side",
		sends: "the auto-learn capture's run: the live history, replayed on a capture agent of its own",
		refused:
			"built once more from the committed conversation; a refusal after that ends the capture, and a notice names the cause",
	},
	"unexpected-stop": {
		source: "side",
		sends: "the smart unexpected-stop judgment: the live history's latest operator request",
		refused:
			"built once more from the committed conversation; a refusal after that skips the judgment (no retry nudge), and a notice names the cause",
	},
	"omfg-validation": {
		source: "side",
		sends: "`/omfg` rule validation: the live history's assistant outputs, to the TTSR judge",
		refused:
			"built once more from the committed conversation; a refusal after that is the `/omfg` panel's error, cause included",
	},
	"sharpshooter-extraction": {
		source: "side",
		sends: "the sharpshooter extraction of a user prompt: that prompt, and the live history's previous human turn and latest reply",
		refused:
			"built once more from the committed conversation; a refusal after that skips the extraction, and a notice names the cause",
	},
	"speech-enhance": {
		source: "side",
		sends: "one block of a streamed or final assistant reply (thinking too in `all` mode), rewritten for speech",
		refused: "the rewrite is dropped and the block falls back to the mechanical cleanup, with no request",
	},
	"mnemopi-extract": {
		source: "side",
		sends: "Mnemopi's fact extraction over the user turns a turn end retains",
		refused:
			"the turn's entries still on the committed branch are sent once under a new ticket; with no user message left, or on a second refusal, the extraction is dropped with a log line. A request Mnemopi sends over the turn's text itself (`llmMode: remote`, a remote embedding) is refused at its send with a log line, and Mnemopi goes on as after any failed remote call",
	},
	"mnemopi-recall": {
		source: "journal",
		sends: "the query embedding of a Mnemopi recall: a prompt's latest turns on the committed branch, the turn a run starts on, or the messages a compaction summarizes",
		refused:
			"the recall's results are dropped and its query is built once more from the committed branch under a new ticket; a second refusal drops the recall with a log line (a compaction's recall is dropped at the first, as the compaction's own request is refused). A recall the session gave no ticket sends nothing remote",
	},
	"annotate-summary": {
		source: "side",
		sends: "`/annotate`'s summary of a session message the user picked",
		refused:
			"the message is re-read from the committed branch and sent once more; a message gone from it is reported to the user",
	},
	"compaction-summary": {
		source: "journal",
		sends: "a compaction's summary request: the branch's entries",
		refused: "the compaction fails with the cause, as any failed compaction does",
	},
	"remote-compaction": {
		source: "journal",
		sends: "every request a compaction puts on the wire itself (remote, provider-native): the branch's entries",
		refused: "the compaction fails with the cause, as any failed compaction does",
	},
	"branch-summary": {
		source: "journal",
		sends: "a `/tree` branch summary request: the left branch's entries",
		refused: "the `/tree` move fails with the cause before it commits",
	},
} as const satisfies Record<string, { source: SessionRequestSource; sends: string; refused: string }>;

/** A path by which a session sends a provider request ({@link SESSION_REQUEST_PATHS}). */
export type SessionRequestPath = keyof typeof SESSION_REQUEST_PATHS;

/**
 * What the request builder read when it issued a ticket: the conversation the request was built from. A ticket binds
 * it, and the send refuses the ticket when the session no longer publishes that conversation
 * ({@link StaleRequestError}).
 */
export interface SessionRequestBinding {
	/**
	 * The session's count of stale marks when the builder issued the ticket. A mark after it means a transition
	 * committed and failed its install while the request was being built: what the builder handed out is no longer
	 * what the journal holds.
	 */
	readonly staleMarks: number;
	/**
	 * The session's count of committed transitions (a `/tree` move, a checkpoint rewind, a switch, a new session, a
	 * fork, a branch, a context reset, a rollback of a published switch) when the builder issued the ticket. A commit
	 * after it moved the conversation the request was built from, whether or not its install succeeded.
	 */
	readonly generation: number;
	/** The leaf of the branch the request was built from (`SessionManager.getLeafId`). */
	readonly leafId: string | null;
	/**
	 * The session manager's branch selection count when the builder issued the ticket
	 * (`SessionManager.getBranchSelectionVersion`): a leaf moved to another branch, not appended to, bumps it.
	 */
	readonly branchVersion: number;
}

/** The builder's admission of one request: what a provider call shows the census. */
export interface SessionRequestTicket extends SessionRequestBinding {
	readonly path: SessionRequestPath;
}

/**
 * A send refused because its ticket no longer binds the conversation the session publishes: a transition committed
 * after the request was built, the leaf moved to another branch, or a failed install left the live history behind the
 * journal. Nothing was sent. The caller builds the request again once from the committed conversation; a second
 * refusal reaches the user with {@link cause}.
 */
export class StaleRequestError extends Error {
	override readonly name = "StaleRequestError";
	constructor(
		message: string,
		readonly path: SessionRequestPath,
		options?: { cause?: unknown },
	) {
		super(message, options);
	}
}

/**
 * Every provider request of `packages/coding-agent/src` that carries no conversation text, by key, with the one source
 * file that sends it and what it sends. A request of this list takes `noConversation(key)` (`provider-send.ts`) as its
 * ticket, and only in `file`; every other request takes a ticket from the session's request builder.
 */
export const NO_CONVERSATION_REQUESTS = {
	"host-title": {
		file: "packages/coding-agent/src/session/agent-session.ts",
		reason:
			"a title for text a host passes in (the first prompt it submits, a plan's topic): that text and the title instructions, never the session's history, so no transition can make it stale",
	},
	"task-label": {
		file: "packages/coding-agent/src/task/label.ts",
		reason: "a subagent's UI label: the assignment text the parent hands the subagent and the label instructions",
	},
	"attached-image-description": {
		file: "packages/coding-agent/src/session/session-provider-boundary.ts",
		reason:
			"a vision model's description of images for a text-only route: the images and the fixed description instructions, no message text",
	},
	"auto-thinking": {
		file: "packages/coding-agent/src/session/model-controls.ts",
		reason:
			"the prompt the user is sending, judged for its thinking effort before it joins the conversation, and the judgment's questions; no history",
	},
	"table-chart": {
		file: "packages/coding-agent/src/session/agent-session.ts",
		reason: "one table of a rendered assistant reply, judged for the chart that draws it; no history",
	},
	"stats-frustration": {
		file: "packages/coding-agent/src/slash-commands/builtin-session.ts",
		reason:
			"the stats dashboard's judgments of stored sessions' user messages, read from their journals on disk; no live session's request",
	},
	find: {
		file: "packages/coding-agent/src/tools/jfind/index.ts",
		reason: "the passages a search found and the query they are judged against; no conversation",
	},
	"eval-judgment": {
		file: "packages/coding-agent/src/eval/judgment-bridge.ts",
		reason: "an eval cell's own judgment state and questions; no conversation",
	},
	"standalone-judge": {
		file: "packages/coding-agent/src/judgment/standalone.ts",
		reason: "a judgment of a command-line tool (`omp find`, `omp stats`) outside any session",
	},
	"codex-prewarm": {
		file: "packages/coding-agent/src/sdk.ts",
		reason:
			"the Codex Responses WebSocket opened when a session is created, before its first turn: a connection and its session id, no message of the conversation",
	},
	"auth-gateway-check-probe": {
		file: "packages/coding-agent/src/cli/auth-gateway-cli.ts",
		reason:
			"`omp auth-gateway check --strict`: a fixed connectivity prompt to each credential's model; no omp session runs in this process",
	},
	"auth-gateway-http": {
		file: "packages/coding-agent/src/cli/auth-gateway-cli.ts",
		reason: "`omp auth-gateway serve` forwards an outside client's own request; no omp session runs in this process",
	},
	"auth-gateway-stdio": {
		file: "packages/coding-agent/src/cli/auth-gateway-stdio.ts",
		reason:
			"`omp auth-gateway stdio` forwards an outside client's own request read from stdin; no omp session runs in this process",
	},
	bench: {
		file: "packages/coding-agent/src/cli/bench-cli.ts",
		reason: "`omp bench`: its fixed benchmark prompts; no session",
	},
	"dry-balance": {
		file: "packages/coding-agent/src/cli/dry-balance-cli.ts",
		reason: "`omp dry-balance`: a fixed probe prompt per credential; no session",
	},
	"if-bench": {
		file: "packages/coding-agent/src/if-bench/index.ts",
		reason: "the instruction-following bench: its fixed dataset prompts; no session",
	},
	"commit-changelog": {
		file: "packages/coding-agent/src/commit/changelog/generate.ts",
		reason: "`omp commit`: the staged diff and the changelog's current entries; no conversation",
	},
	"commit-conventional": {
		file: "packages/coding-agent/src/commit/conventional/inference.ts",
		reason: "`omp commit`: analysis prompts built from the staged diff; no conversation",
	},
	"commit-message": {
		file: "packages/coding-agent/src/utils/commit-message-generator.ts",
		reason: "an isolated task's commit message: the task's diff; no conversation",
	},
	"edit-auto-repair": {
		file: "packages/coding-agent/src/edit/auto-repair.ts",
		reason:
			"the edit tool call's own argument and the file it edits, written by the model in a turn whose model call carried the ticket",
	},
	"eval-completion": {
		file: "packages/coding-agent/src/eval/completion-bridge.ts",
		reason:
			"an eval cell's `completion()` prompt: the tool call's own argument, written by the model in a turn whose model call carried the ticket",
	},
	"read-image-question": {
		file: "packages/coding-agent/src/tools/read.ts",
		reason:
			"`read <image>?q=`: the image file and the question, the tool call's own argument, written by the model in a turn whose model call carried the ticket",
	},
	"image-gen-tool": {
		file: "packages/coding-agent/src/tools/image-gen.ts",
		reason:
			"the image tool's prompt and input images: the tool call's own argument, written by the model in a turn whose model call carried the ticket",
	},
	"ask-question-speech": {
		file: "packages/coding-agent/src/tools/ask.ts",
		reason:
			"the ask tool's questions rewritten for speech: the tool call's own argument, written by the model in a turn whose model call carried the ticket",
	},
	"tts-tool": {
		file: "packages/coding-agent/src/tools/tts.ts",
		reason:
			"the tts tool's text: the tool call's own argument, written by the model in a turn whose model call carried the ticket",
	},
	"web-search-anthropic": {
		file: "packages/coding-agent/src/web/search/providers/anthropic.ts",
		reason:
			"the web search query: the tool call's own argument, written by the model in a turn whose model call carried the ticket",
	},
	"web-search-codex": {
		file: "packages/coding-agent/src/web/search/providers/codex.ts",
		reason:
			"the web search query: the tool call's own argument, written by the model in a turn whose model call carried the ticket",
	},
	"web-search-gemini-code-assist": {
		file: "packages/coding-agent/src/web/search/providers/gemini.ts",
		reason:
			"the web search query (Cloud Code Assist): the tool call's own argument, written by the model in a turn whose model call carried the ticket",
	},
	"web-search-gemini-api": {
		file: "packages/coding-agent/src/web/search/providers/gemini.ts",
		reason:
			"the web search query (Gemini API): the tool call's own argument, written by the model in a turn whose model call carried the ticket",
	},
	"web-search-openai": {
		file: "packages/coding-agent/src/web/search/providers/openai.ts",
		reason:
			"the web search query: the tool call's own argument, written by the model in a turn whose model call carried the ticket",
	},
	"web-search-openrouter": {
		file: "packages/coding-agent/src/web/search/providers/openrouter.ts",
		reason:
			"the web search query: the tool call's own argument, written by the model in a turn whose model call carried the ticket",
	},
	"web-search-perplexity-responses": {
		file: "packages/coding-agent/src/web/search/providers/perplexity.ts",
		reason:
			"the web search query (Responses API): the tool call's own argument, written by the model in a turn whose model call carried the ticket",
	},
	"web-search-perplexity-completions": {
		file: "packages/coding-agent/src/web/search/providers/perplexity.ts",
		reason:
			"the web search query (Chat Completions API): the tool call's own argument, written by the model in a turn whose model call carried the ticket",
	},
	"web-search-perplexity-ask": {
		file: "packages/coding-agent/src/web/search/providers/perplexity.ts",
		reason:
			"the web search query (perplexity.ai ask endpoint: cookies, OAuth or anonymous): the tool call's own argument, written by the model in a turn whose model call carried the ticket",
	},
	"web-search-xai": {
		file: "packages/coding-agent/src/web/search/providers/xai.ts",
		reason:
			"the web search query: the tool call's own argument, written by the model in a turn whose model call carried the ticket",
	},
	"x-reader": {
		file: "packages/coding-agent/src/web/scrapers/twitter.ts",
		reason:
			"the X post the read tool was given: the tool call's own argument, written by the model in a turn whose model call carried the ticket",
	},
	"job-widget-author": {
		file: "packages/coding-agent/src/job-widgets/author.ts",
		reason: "a background job's redacted output samples; no conversation text",
	},
	"job-widget-caption": {
		file: "packages/coding-agent/src/job-widgets/caption.ts",
		reason:
			"a bash call's command and intent: the tool call's own argument, written by the model in a turn whose model call carried the ticket",
	},
	"skill-description": {
		file: "packages/coding-agent/src/extensibility/skill-descriptions.ts",
		reason: "a skill file's description text to compress; no conversation",
	},
	"memories-stage-one": {
		file: "packages/coding-agent/src/memories/index.ts",
		reason:
			"a finished thread's stored rollout items read from disk, with no live session that could build the request",
	},
	"memories-consolidation": {
		file: "packages/coding-agent/src/memories/index.ts",
		reason:
			"raw memories and rollout summaries already derived from finished threads, with no live session that could build the request",
	},
	"mnemopi-consolidation": {
		file: "packages/coding-agent/src/mnemopi/backend.ts",
		reason:
			"Mnemopi's requests other than a retained turn's extraction (consolidation of stored memories, a `retain` tool's text): stored memories and tool arguments, no live history",
	},
	"mnemopi-memory": {
		file: "packages/coding-agent/src/mnemopi/turn-extraction.ts",
		reason:
			"a request a session's Mnemopi memory sends on its own transport outside a retained turn (a consolidation on its remote endpoint, an embedding of stored memories or tool arguments): no live history",
	},
	"sharpshooter-consolidate": {
		file: "packages/coding-agent/src/sharpshooter/consolidate.ts",
		reason: "sharpshooter's stored memory files; no conversation",
	},
	"stt-dictation": {
		file: "packages/coding-agent/src/stt/stt-controller.ts",
		reason: "the user's dictated audio, sent to be transcribed before it becomes a message; no history",
	},
	"connection-prewarm": {
		file: "packages/coding-agent/src/session/connection-prewarm.ts",
		reason: "a `HEAD` to the model's host; no body",
	},
	"legacy-pi-ai": {
		file: "packages/coding-agent/src/extensibility/legacy-pi-ai-shim.ts",
		reason: "a legacy extension's own request over what it passes",
	},
	"legacy-coding-agent-compact": {
		file: "packages/coding-agent/src/extensibility/legacy-pi-coding-agent-shim.ts",
		reason: "a legacy extension's own compaction request over what it passes",
	},
	"provider-files-purge": {
		file: "packages/coding-agent/src/cli/images-cli.ts",
		reason: "`omp images purge`: deletes of cached provider file handles by id; no conversation",
	},
} as const satisfies Record<string, { file: `packages/coding-agent/src/${string}.ts`; reason: string }>;

/** A request of {@link NO_CONVERSATION_REQUESTS}, by key. */
export type NoConversationRequest = keyof typeof NO_CONVERSATION_REQUESTS;

/**
 * Every send of `packages/coding-agent/src` that names no model at the send point (`ticketedFetch` in
 * `provider-send.ts`), by key: the file that sends it, the one line that says why it names none, and its send point,
 * where its one in-flight slot is taken and the guards are read in the step that sends. Every send meets the ticket,
 * `/pause` and the cost gate of the request that holds its ticket. Every other send names its model.
 */
export const NO_MODEL_SENDS = {
	"provider-file": {
		file: "packages/coding-agent/src/blob-broker",
		reason: "a Files API upload or delete runs no model and bills no tokens",
		sendPoint:
			"`ticketedFetch`: it takes the slot of the provider that stores the file; no cooldown, which is a model's",
	},
	"auth-gateway-chat": {
		file: "packages/coding-agent/src/session/provider-send.ts",
		reason:
			"the gateway's chat routes forward an outside client's request, built for the model each route resolves per request",
		sendPoint:
			"pi-ai's chat dispatch (`withProviderInFlightLimit` in packages/ai/src/stream.ts): it takes the request's one slot, and `ticketedFetch` reads the dispatch's model's guards in the step that sends; a request outside a chat dispatch is refused",
	},
} as const satisfies Record<string, { file: `packages/coding-agent/src/${string}`; reason: string; sendPoint: string }>;

/** The key of a send that names no model ({@link NO_MODEL_SENDS}). */
export type NoModelSend = keyof typeof NO_MODEL_SENDS;

/** A provider call of the session that carries no ticket its request builder issued. */
export class SessionRequestCensusError extends Error {
	override readonly name = "SessionRequestCensusError";
}

/** The tickets one session's request builder issued, and the check each provider call of the session passes. */
export class SessionRequestCensus {
	readonly #issued = new WeakSet<SessionRequestTicket>();

	/** A ticket for one request of `path`, built from the conversation `binding` names. Only the builder calls it. */
	issue(path: SessionRequestPath, binding: SessionRequestBinding): SessionRequestTicket {
		const ticket: SessionRequestTicket = Object.freeze({
			path,
			staleMarks: binding.staleMarks,
			generation: binding.generation,
			leafId: binding.leafId,
			branchVersion: binding.branchVersion,
		});
		this.#issued.add(ticket);
		return ticket;
	}

	/**
	 * The ticket of the provider call `call` names when it is one this census issued; otherwise
	 * {@link SessionRequestCensusError}, thrown before anything is sent.
	 */
	admit(ticket: unknown, call: string): SessionRequestTicket {
		if (typeof ticket === "object" && ticket !== null && this.#issued.has(ticket as SessionRequestTicket)) {
			return ticket as SessionRequestTicket;
		}
		throw new SessionRequestCensusError(
			`${call} reached the provider without a ticket from the session's request builder, so nothing checked that ` +
				`it sends what the journal holds. Known request paths: ${Object.keys(SESSION_REQUEST_PATHS).join(", ")}.`,
		);
	}
}
