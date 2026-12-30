/**
 * A reply's settle work (`TurnRecovery.onAssistantSettledSuccessfully`) runs after the session's `message_end`
 * notifications and the reply's write, and the agent loop does not wait for either. A reply that asked for a tool can
 * therefore settle after the run ran the tool, met a 429 or a cooling route's hold, and began a retry attempt. The
 * first rows hold the first tool-call reply (by an extension's `message_end` handler, or by its own write) until the
 * attempt is under way, then assert the retry still runs and the saga ends once, with the reply that answered it.
 * The later rows assert the `continued` marks such a reply writes: only for the kept turns its own `message_end`
 * took, whatever failed, was kept or was prompted before its settle ran.
 *
 * Live: process 355066 on 2026-12-29 logged 69 automatic retries skipped as `should-continue-false` up to 16:30Z;
 * of the 16 from 15:58Z to 16:44:28Z, 13 followed a cooling hold and 2 a 429.
 */
import { describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { modelCooldownHoldMessage } from "@oh-my-pi/pi-coding-agent/session/model-cooldown-guard";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger } from "@oh-my-pi/pi-utils";
import {
	lastAssistant,
	OPUS_ROUTE,
	type RowSessionOptions,
	routeOf,
	routesOf,
	SOL_ROUTE,
	turn,
	useRouteRows,
} from "./helpers/model-route-rows";

const rows = useRouteRows({ name: "retry-saga-late-settle" });

const RATE_LIMITED: MockResponse = {
	stopReason: "error",
	errorMessage:
		'429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your rate limit"}} retry-after-ms=5',
};
const TOOL_CALL: MockResponse = { content: [{ type: "toolCall", name: "noop", arguments: {} }] };
const DONE: MockResponse = { content: ["Done."] };
const PARTIAL = "The first half of the answer, which the rate limit cut off.";
/** A non-retryable refusal: the saga it ends fails. */
const REFUSED: MockResponse = {
	stopReason: "error",
	errorMessage: '400 {"type":"error","error":{"type":"invalid_request_error","message":"A refusal no retry answers"}}',
};

/**
 * A stream that died after `text` rendered. The turn is kept and continued where it stopped, outside any retry saga
 * (`TurnRecovery.handleCommittedTextStreamStall`), so it takes no attempt of its own.
 */
const stalled = (text: string): MockResponse => ({
	stopReason: "error",
	errorMessage: "Anthropic stream stalled while waiting for the next event",
	content: [text],
});

/** Opus's reply when the route is cooling: the guard holds the call and it ends with the hold's text. */
function coolingHold(): MockResponse {
	const untilMs = Date.now() + 60_000;
	const cause = `error: ${RATE_LIMITED.errorMessage}`;
	rows.registry.suppressSelector(OPUS_ROUTE, untilMs, cause);
	return { stopReason: "error", errorMessage: modelCooldownHoldMessage(OPUS_ROUTE, untilMs, cause) };
}

const NOOP: AgentTool = {
	name: "noop",
	label: "Noop",
	description: "Does nothing",
	parameters: type({}),
	execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
};

/**
 * Where the held reply is let go: at the `releaseAt`-th retry's start, at the scheduling of its continuation, as soon
 * as the saga's `releaseAt`-th attempt has begun (before it waits on any write), at the end of that attempt, at the
 * scheduling of a stream-stall continuation, or once a second prompt has been answered. `watchdog` means none of
 * these came within {@link WATCHDOG_MS}.
 */
type Release =
	| "retry-start"
	| "retry-scheduled"
	| "attempt-begun"
	| "retry-end"
	| "stall-scheduled"
	| "next-prompt"
	| "watchdog";

/** What holds the first tool-call reply's settle: an extension's `message_end` handler, or the reply's own write. */
type HeldBy = "handler" | "write";

/**
 * How long a hold waits for its release point before it lets go on its own, failing the row instead of hanging it.
 * Each row runs in under 100 ms here (measured 2026-12-29), and a release point that never comes is a fault.
 */
const WATCHDOG_MS = 2_000;

interface Hold {
	/** The number of provider requests when the hold began; undefined when nothing was held. */
	startedAtRequests?: number;
	/** What let it go; undefined while it still waits. */
	releasedBy?: Release;
}

/** Whether `message` is an assistant reply that asks for a tool. */
function asksForTool(message: { role?: string; content?: unknown } | undefined): boolean {
	const content = message?.content;
	return (
		message?.role === "assistant" &&
		Array.isArray(content) &&
		content.some(block => typeof block === "object" && block !== null && "type" in block && block.type === "toolCall")
	);
}

/**
 * A hold on the first tool-call reply's settle, and the gate that lets it go. A release point counts only once the
 * reply is held. The watchdog counts at any time: a hold that starts after it fired lets go at once, so the row ends
 * and fails on `releasedBy: "watchdog"` instead of waiting for a release that already passed.
 */
function holdGate(requestCount: () => number): {
	hold: Hold;
	wait: () => Promise<void>;
	release: (by: Release) => void;
} {
	const hold: Hold = {};
	const { promise, resolve } = Promise.withResolvers<void>();
	return {
		hold,
		wait: () => {
			hold.startedAtRequests = requestCount();
			return promise;
		},
		release: by => {
			if (hold.releasedBy !== undefined) return;
			if (hold.startedAtRequests === undefined && by !== "watchdog") return;
			hold.releasedBy = by;
			resolve();
		},
	};
}

/** An extension whose `message_end` handler waits on `wait` for the first reply that asks for a tool. */
function heldRunner(wait: () => Promise<void>): ExtensionRunner {
	let held = false;
	return {
		hasHandlers: (eventType: string) => eventType === "message_end",
		emit: async (event: { type: string; message?: { role?: string; content?: unknown } }) => {
			if (held || event.type !== "message_end" || !asksForTool(event.message)) return undefined;
			held = true;
			await wait();
			return undefined;
		},
		emitBeforeAgentStart: async () => undefined,
	} as unknown as ExtensionRunner;
}

/**
 * Holds the first tool-call reply's own write: the session's check whether the reply is already stored
 * (`#persistSessionMessageIfMissing`, through `withHistory`), which its settle awaits. A slow session store does this.
 */
function holdWrite(live: AgentSession, sessionManager: SessionManager, wait: () => Promise<void>): void {
	let armed = false;
	let held = false;
	live.subscribe(event => {
		if (event.type === "message_end" && !held && asksForTool(event.message)) armed = true;
	});
	const withHistory = sessionManager.withHistory.bind(sessionManager);
	vi.spyOn(sessionManager, "withHistory").mockImplementation(async body => {
		if (armed && !held && new Error().stack?.includes("persistSessionMessageIfMissing") === true) {
			held = true;
			await wait();
		}
		return withHistory(body);
	});
}

/** Each `auto_retry_end` the session emitted, with the count of provider requests sent before it. */
function retryEnds(live: AgentSession, requestCount: () => number) {
	const ends: { success: boolean; attempt: number; afterRequests: number }[] = [];
	live.subscribe(event => {
		if (event.type === "auto_retry_end") {
			ends.push({ success: event.success, attempt: event.attempt, afterRequests: requestCount() });
		}
	});
	return ends;
}

interface RunOptions {
	/** Which retry (or attempt, for `retry-end`) lets the held reply go: 1 for the first. */
	releaseAt?: number;
	/** What holds the reply: its `message_end` handler (the default) or its write. */
	heldBy?: HeldBy;
	/** The replies by route, for a row whose replies are not Opus's alone. */
	answer?: RowSessionOptions["answer"];
	chains?: Record<string, string[]>;
	/** Runs on the session before its prompt. */
	before?: (live: AgentSession) => void;
	/** Reads the session once the prompt is over. */
	after?: (live: AgentSession, sessionManager: SessionManager) => void;
}

/**
 * Runs one prompt on Opus whose replies, by request, are `replies` (or `options.answer`), with the first tool-call
 * reply's settle held until `release` (or not held, for `release: undefined`). For `next-prompt`, a second prompt
 * runs and is answered while the reply is held.
 */
async function run(replies: MockResponse[], release: Release | undefined, options: RunOptions = {}) {
	const releaseAt = options.releaseAt ?? 1;
	let requestCount = () => 0;
	const gate = holdGate(() => requestCount());
	const heldBy = release === undefined ? undefined : (options.heldBy ?? "handler");
	const { live, requests, sessionManager } = rows.session({
		model: rows.opus,
		tools: [NOOP],
		chains: options.chains,
		extra: heldBy === "handler" ? { extensionRunner: heldRunner(gate.wait) } : {},
		answer: options.answer ?? ((_model, attempt) => replies[attempt - 1] ?? DONE),
	});
	requestCount = () => requests.length;
	if (heldBy === "write") holdWrite(live, sessionManager, gate.wait);
	options.before?.(live);
	let count = 0;
	if (release === "retry-start") {
		live.subscribe(event => {
			if (event.type === "auto_retry_start" && ++count === releaseAt) gate.release(release);
		});
	} else if (release === "retry-end") {
		live.subscribe(event => {
			if (event.type === "auto_retry_end" && event.attempt === releaseAt) gate.release(release);
		});
	} else if (release === "retry-scheduled" || release === "stall-scheduled") {
		const source = release === "retry-scheduled" ? "automatic-retry" : "stream-stall-continue";
		const debug = logger.debug.bind(logger);
		vi.spyOn(logger, "debug").mockImplementation((message: string, context?: Record<string, unknown>) => {
			if (message === "agent.continue scheduled" && context?.source === source && ++count === releaseAt) {
				gate.release(release);
			}
			return debug(message, context);
		});
	}
	let finished = false;
	if (release === "attempt-begun") {
		// On the ordinary retry path an attempt counts itself, then waits on the failed reply's write, which queues
		// behind the held write, and emits `auto_retry_start` only after that wait (a cooling route's retry emits it
		// before). So the count itself is read, once per turn of the event loop.
		const poll = () => {
			if (live.retryAttempt >= releaseAt) gate.release(release);
			if (!finished && gate.hold.releasedBy === undefined) setImmediate(poll);
		};
		setImmediate(poll);
	}
	const ends = retryEnds(live, requestCount);
	// Only a held row can wait on a release point; an unheld row has nothing for the watchdog to let go.
	const watchdog = release === undefined ? undefined : setTimeout(() => gate.release("watchdog"), WATCHDOG_MS);
	try {
		if (release === "next-prompt") {
			await live.prompt("Run the tool, then answer");
			await live.prompt("A new question");
			gate.release(release);
			await live.waitForIdle();
		} else {
			await turn(live, "Run the tool, then answer");
		}
	} finally {
		finished = true;
		clearTimeout(watchdog);
	}
	options.after?.(live, sessionManager);
	return {
		routes: routesOf(requests),
		stopReason: lastAssistant(live)?.stopReason,
		ends,
		hold: gate.hold,
	};
}

describe("a reply that settles after a newer retry attempt began", () => {
	for (const release of ["retry-start", "retry-scheduled"] as const) {
		it(`the tool-call reply before a 429, let go at the retry's ${release}: the retry runs and its answer ends the saga`, async () => {
			const result = await run([TOOL_CALL, RATE_LIMITED, DONE], release);

			expect(result).toEqual({
				routes: [OPUS_ROUTE, OPUS_ROUTE, OPUS_ROUTE],
				stopReason: "stop",
				ends: [{ success: true, attempt: 1, afterRequests: 3 }],
				// The handler held the tool-call reply from its own request until the retry was under way.
				hold: { startedAtRequests: 1, releasedBy: release },
			});
		});

		it(`a retry's own tool-call reply, let go at the next 429's retry ${release}: the saga goes on to its second attempt`, async () => {
			const result = await run([RATE_LIMITED, TOOL_CALL, RATE_LIMITED, DONE], release, { releaseAt: 2 });

			expect(result).toEqual({
				routes: [OPUS_ROUTE, OPUS_ROUTE, OPUS_ROUTE, OPUS_ROUTE],
				stopReason: "stop",
				ends: [{ success: true, attempt: 2, afterRequests: 4 }],
				hold: { startedAtRequests: 2, releasedBy: release },
			});
		});

		it(`the tool-call reply before a cooling route's hold, let go at the hold's retry ${release}: the turn goes on on the next route`, async () => {
			const result = await run([], release, {
				chains: { [OPUS_ROUTE]: [SOL_ROUTE] },
				answer: (model, attempt) => {
					if (routeOf(model) !== OPUS_ROUTE) return DONE;
					return attempt === 1 ? TOOL_CALL : coolingHold();
				},
			});

			expect(result).toEqual({
				routes: [OPUS_ROUTE, OPUS_ROUTE, SOL_ROUTE],
				stopReason: "stop",
				ends: [{ success: true, attempt: 1, afterRequests: 3 }],
				hold: { startedAtRequests: 1, releasedBy: release },
			});
		});
	}

	for (const failure of ["a 429", "a cooling route's hold"] as const) {
		it(`the tool-call reply before ${failure}, its write held until the retry's attempt began: the turn goes on and the retry's answer ends the saga`, async () => {
			const cooling = failure === "a cooling route's hold";
			const result = await run([], "attempt-begun", {
				heldBy: "write",
				chains: cooling ? { [OPUS_ROUTE]: [SOL_ROUTE] } : undefined,
				answer: (model, attempt) => {
					if (routeOf(model) !== OPUS_ROUTE || attempt > 2) return DONE;
					if (attempt === 1) return TOOL_CALL;
					return cooling ? coolingHold() : RATE_LIMITED;
				},
			});

			expect(result).toEqual({
				routes: [OPUS_ROUTE, OPUS_ROUTE, cooling ? SOL_ROUTE : OPUS_ROUTE],
				stopReason: "stop",
				ends: [{ success: true, attempt: 1, afterRequests: 3 }],
				hold: { startedAtRequests: 1, releasedBy: "attempt-begun" },
			});
		});
	}

	it("control, nothing held: the retry's answer ends the saga at its own message_end", async () => {
		const result = await run([TOOL_CALL, RATE_LIMITED, DONE], undefined);

		expect(result).toEqual({
			routes: [OPUS_ROUTE, OPUS_ROUTE, OPUS_ROUTE],
			stopReason: "stop",
			ends: [{ success: true, attempt: 1, afterRequests: 3 }],
			hold: {},
		});
	});

	/** Whether `message` is an assistant reply whose text is `text`. */
	const says = (message: { role: string; content?: unknown }, text: string) =>
		message.role === "assistant" &&
		Array.isArray(message.content) &&
		message.content.some(
			block => typeof block === "object" && block !== null && "text" in block && block.text === text,
		);

	/** A stored reply's `continued` mark, and whether a context rebuilt from the session holds the reply. */
	interface KeptState {
		continued: boolean | undefined;
		/** What a reopened session gives the model. */
		rebuilt: boolean;
	}

	/** The {@link KeptState} of the stored reply that says `text`. */
	function keptState(sessionManager: SessionManager, text: string): KeptState {
		const entry = sessionManager
			.getEntries()
			.find(candidate => candidate.type === "message" && says(candidate.message, text));
		return {
			continued:
				entry?.type === "message" && entry.message.role === "assistant" ? entry.message.continued : undefined,
			rebuilt: sessionManager.buildSessionContext().messages.some(message => says(message, text)),
		};
	}

	/** The reply that continues a cut-off answer: the rate limit's HTTP status, which the mock cannot set. */
	const rateLimitStatus = (live: AgentSession) => {
		live.setTextOutputCommitted(true);
		live.subscribe(event => {
			if (
				event.type === "message_end" &&
				event.message.role === "assistant" &&
				event.message.errorMessage?.startsWith("429") === true
			) {
				event.message.errorStatus = 429;
			}
		});
	};

	const SECOND_PARTIAL = "A second answer, cut off after the tool ran.";

	for (const second of ["a 429", "a second cut-off answer"] as const) {
		it(`a cut-off answer a retry continued keeps its continued mark when the retry's tool-call reply settles after a newer attempt began on ${second}, and that attempt fails`, async () => {
			let state: { first: KeptState; second: KeptState } | undefined;
			const result = await run(
				[
					{ ...RATE_LIMITED, content: [PARTIAL] },
					TOOL_CALL,
					second === "a 429" ? RATE_LIMITED : { ...RATE_LIMITED, content: [SECOND_PARTIAL] },
					REFUSED,
				],
				"retry-start",
				{
					releaseAt: 2,
					// The cut-off text was shown, so a retry continues it rather than asking again.
					before: rateLimitStatus,
					after: (_live, sessionManager) => {
						state = {
							first: keptState(sessionManager, PARTIAL),
							second: keptState(sessionManager, SECOND_PARTIAL),
						};
					},
				},
			);

			expect({ routes: result.routes, ends: result.ends, hold: result.hold, state }).toEqual({
				routes: [OPUS_ROUTE, OPUS_ROUTE, OPUS_ROUTE, OPUS_ROUTE],
				// The refusal ends the attempt the tool-call reply's late settle left open.
				ends: [{ success: false, attempt: 2, afterRequests: 4 }],
				hold: { startedAtRequests: 2, releasedBy: "retry-start" },
				state: {
					// The tool-call reply continued the first answer, so the first answer stays in the model's context.
					first: { continued: true, rebuilt: true },
					// Nothing continued the second (its retry was refused), so it stays unmarked: the late reply marks
					// only the turns its own `message_end` took.
					second: { continued: undefined, rebuilt: false },
				},
			});
		});
	}

	for (const terminal of ["a refusal", "an answer"] as const) {
		it(`a tool-call reply that closes its saga marks the answer it continued, not a stall's partial kept after it ended (${terminal} ends the turn)`, async () => {
			let state: { first: KeptState; second: KeptState } | undefined;
			const result = await run(
				[
					{ ...RATE_LIMITED, content: [PARTIAL] },
					TOOL_CALL,
					stalled(SECOND_PARTIAL),
					terminal === "a refusal" ? REFUSED : DONE,
				],
				"stall-scheduled",
				{
					// A stream stall keeps its partial and continues it without an attempt of its own, so the held
					// reply's settle still closes the saga: it must mark only what it continued.
					before: rateLimitStatus,
					after: (_live, sessionManager) => {
						state = {
							first: keptState(sessionManager, PARTIAL),
							second: keptState(sessionManager, SECOND_PARTIAL),
						};
					},
				},
			);

			expect({ routes: result.routes, ends: result.ends, hold: result.hold, state }).toEqual({
				routes: [OPUS_ROUTE, OPUS_ROUTE, OPUS_ROUTE, OPUS_ROUTE],
				// The held reply settles once the stall's continuation is scheduled, before that continuation's request.
				ends: [{ success: true, attempt: 1, afterRequests: 3 }],
				hold: { startedAtRequests: 2, releasedBy: "stall-scheduled" },
				state: {
					first: { continued: true, rebuilt: true },
					// Only the answer that continued the stall's partial marks it.
					second:
						terminal === "a refusal"
							? { continued: undefined, rebuilt: false }
							: { continued: true, rebuilt: true },
				},
			});
		});
	}

	it("with no retry saga open, a late reply marks the stalled answer it continued and not the one kept after it ended", async () => {
		let state: { first: KeptState; second: KeptState } | undefined;
		const result = await run([stalled(PARTIAL), TOOL_CALL, stalled(SECOND_PARTIAL), REFUSED], "stall-scheduled", {
			releaseAt: 2,
			// Stream stalls continue outside any retry saga, so every settle here takes the no-saga path.
			before: live => live.setTextOutputCommitted(true),
			after: (_live, sessionManager) => {
				state = {
					first: keptState(sessionManager, PARTIAL),
					second: keptState(sessionManager, SECOND_PARTIAL),
				};
			},
		});

		expect({ routes: result.routes, ends: result.ends, hold: result.hold, state }).toEqual({
			routes: [OPUS_ROUTE, OPUS_ROUTE, OPUS_ROUTE, OPUS_ROUTE],
			// No retry saga ever opened.
			ends: [],
			hold: { startedAtRequests: 2, releasedBy: "stall-scheduled" },
			state: {
				first: { continued: true, rebuilt: true },
				second: { continued: undefined, rebuilt: false },
			},
		});
	});

	it("a new prompt, answered while the tool-call reply is held, leaves the reply the marks it owes", async () => {
		let state: { first: KeptState; second: KeptState } | undefined;
		const result = await run(
			[
				{ ...RATE_LIMITED, content: [PARTIAL] },
				TOOL_CALL,
				{ ...RATE_LIMITED, content: [SECOND_PARTIAL] },
				REFUSED,
				DONE,
			],
			"next-prompt",
			{
				// `resetForNewPrompt` forgets the kept turns; the held reply still owes the mark for the one it continued.
				before: rateLimitStatus,
				after: (_live, sessionManager) => {
					state = {
						first: keptState(sessionManager, PARTIAL),
						second: keptState(sessionManager, SECOND_PARTIAL),
					};
				},
			},
		);

		expect({ routes: result.routes, ends: result.ends, hold: result.hold, state }).toEqual({
			routes: [OPUS_ROUTE, OPUS_ROUTE, OPUS_ROUTE, OPUS_ROUTE, OPUS_ROUTE],
			ends: [{ success: false, attempt: 2, afterRequests: 4 }],
			hold: { startedAtRequests: 2, releasedBy: "next-prompt" },
			state: {
				first: { continued: true, rebuilt: true },
				second: { continued: undefined, rebuilt: false },
			},
		});
	});
});

describe("the hold gate", () => {
	it("control: a release point before the hold begins is ignored, and one after it lets the hold go", async () => {
		const gate = holdGate(() => 1);
		gate.release("retry-start");
		expect(gate.hold).toEqual({});

		const held = gate.wait();
		gate.release("retry-end");
		await held;

		expect(gate.hold).toEqual({ startedAtRequests: 1, releasedBy: "retry-end" });
	});

	it("control: a watchdog that fired before the hold began lets the hold go at once, as a failure", async () => {
		const gate = holdGate(() => 1);
		gate.release("watchdog");

		await gate.wait();

		expect(gate.hold).toEqual({ startedAtRequests: 1, releasedBy: "watchdog" });
	});
});
