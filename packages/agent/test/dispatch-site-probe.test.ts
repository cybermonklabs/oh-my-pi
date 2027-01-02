/**
 * The compaction requests in this package send on their own, beside the
 * provider chokepoint. Awaiting a hold proves only that it was open when it
 * answered: `/pause` can engage in any microtask between that answer and the
 * send, and the request still goes out. A site keeps the promise of the hold
 * only when it sends in the same synchronous step as its last read.
 *
 * Each test here sends one request per microtask depth, with a gate that
 * closes that many microtasks after the hold is first asked, and asks whether
 * anything reached the wire while the gate read closed.
 */
import { describe, expect, test } from "bun:test";
import {
	buildCompactionV2Request,
	requestCompactionV2Streaming,
	requestOpenAiRemoteCompaction,
	requestRemoteCompaction,
} from "@oh-my-pi/pi-agent-core/compaction/openai";
import type { FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

/** Deep enough to reach past every microtask between a hold's answer and the send. */
const MAX_DEPTH = 24;

const USER_ITEM = { type: "message", role: "user", content: [{ type: "input_text", text: "real user" }] };
const COMPACTION_ITEM = { type: "compaction", encrypted_content: "enc_123" };

/** One turn of the event loop: every microtask queued before it has run. */
function loopTurn(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

/** Runs `fn` `depth` microtasks from now. */
function afterMicrotasks(depth: number, fn: () => void): void {
	queueMicrotask(() => (depth <= 1 ? fn() : afterMicrotasks(depth - 1, fn)));
}

/** A gate a test closes and opens, as `/pause` builds one: closed, its hold parks until reopened. */
interface Gate {
	readonly hold: () => void | Promise<void>;
	readonly closed: boolean;
	close(): void;
	open(): void;
}

function pauseGate(): Gate {
	let closed = false;
	let reopened = Promise.withResolvers<void>();
	return {
		hold: () => (closed ? reopened.promise : undefined),
		get closed() {
			return closed;
		},
		close() {
			if (closed) return;
			closed = true;
			reopened = Promise.withResolvers<void>();
		},
		open() {
			closed = false;
			reopened.resolve();
		},
	};
}

interface DepthRun {
	/** Depths at which the gate closed before the request reached the wire. */
	closedFirst: number[];
	/** Depths at which the request reached the wire while the gate read closed. */
	sentClosed: number[];
	/** How many depths reached the wire at all: a request that failed earlier counts for nothing. */
	wired: number;
}

/**
 * Sends one request per depth from 1 to {@link MAX_DEPTH}, each with a fresh
 * gate that closes `depth` microtasks after the hold is first asked. `send`
 * starts the request with that hold and calls `onWire` when the request
 * reaches the wire.
 */
async function closeAtEachDepth(
	send: (hold: () => void | Promise<void>, onWire: () => void) => Promise<unknown>,
): Promise<DepthRun> {
	const closedFirst: number[] = [];
	const sentClosed: number[] = [];
	let wired = 0;
	for (let depth = 1; depth <= MAX_DEPTH; depth++) {
		const gate = pauseGate();
		const asked = Promise.withResolvers<void>();
		const reached = Promise.withResolvers<void>();
		let onWire = false;
		let armed = true;
		const hold = () => {
			if (armed) {
				armed = false;
				asked.resolve();
				afterMicrotasks(depth, () => {
					if (!onWire) closedFirst.push(depth);
					gate.close();
				});
			}
			return gate.hold();
		};
		const done = send(hold, () => {
			if (gate.closed) sentClosed.push(depth);
			if (!onWire) wired++;
			onWire = true;
			reached.resolve();
			// A request that answers with an error still reached the wire, which is what this counts.
		}).then(
			() => undefined,
			() => undefined,
		);
		await Promise.race([asked.promise, done]);
		// Every microtask the close is queued behind has run by the next turn, so
		// a request the gate holds has parked; reopening lets it finish.
		await loopTurn();
		gate.open();
		await Promise.race([reached.promise, done]);
		await done;
	}
	return { closedFirst, sentClosed, wired };
}

function makeOpenAiModel(overrides: Record<string, unknown> = {}): Model<"openai-responses"> {
	return buildModel({
		id: "gpt-5",
		name: "GPT-5",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 400000,
		maxTokens: 128000,
		...overrides,
	}) as Model<"openai-responses">;
}

const V2_MODEL = makeOpenAiModel({
	remoteCompaction: { enabled: true, v2StreamingEnabled: true, v2Endpoint: "https://compact.example/v1/responses" },
});

function v2Completed(): Response {
	const events = [
		{ type: "response.output_item.done", output_index: 0, item: COMPACTION_ITEM },
		{ type: "response.completed" },
	];
	const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

describe("a compaction request goes out only while its hold reads open", () => {
	test("the configured remote endpoint", async () => {
		const run = await closeAtEachDepth((hold, onWire) =>
			requestRemoteCompaction(
				"https://compaction.example.test/summarize",
				{ systemPrompt: "summarize", prompt: "hello", maxTokens: 1024 },
				undefined,
				{
					beforeDispatch: hold,
					fetch: (async () => {
						onWire();
						return Response.json({ summary: "summary" });
					}) as FetchImpl,
				},
			),
		);

		expect(run.sentClosed).toEqual([]);
		expect(run.closedFirst).toEqual([]);
		expect(run.wired).toBe(MAX_DEPTH);
	});

	test("the OpenAI compact endpoint", async () => {
		const model = makeOpenAiModel();
		const run = await closeAtEachDepth((hold, onWire) =>
			requestOpenAiRemoteCompaction(model, "test-key", [USER_ITEM], "instructions", undefined, {
				beforeDispatch: hold,
				fetch: (async () => {
					onWire();
					return Response.json({ output: [COMPACTION_ITEM] });
				}) as FetchImpl,
			}),
		);

		expect(run.sentClosed).toEqual([]);
		expect(run.closedFirst).toEqual([]);
		expect(run.wired).toBe(MAX_DEPTH);
	});

	test("the streaming compact endpoint", async () => {
		const run = await closeAtEachDepth((hold, onWire) =>
			requestCompactionV2Streaming(
				V2_MODEL,
				"test-key",
				buildCompactionV2Request(V2_MODEL, {
					model: V2_MODEL.id,
					input: [USER_ITEM],
					instructions: "instructions",
					stream: true,
					store: false,
				}),
				undefined,
				{
					beforeDispatch: hold,
					fetch: (async () => {
						onWire();
						return v2Completed();
					}) as FetchImpl,
					retryWait: async () => {},
				},
			),
		);

		expect(run.sentClosed).toEqual([]);
		expect(run.closedFirst).toEqual([]);
		expect(run.wired).toBe(MAX_DEPTH);
	});

	// The control: a site that awaits its hold and sends one microtask later is
	// what the three above must not be, and this run is how the check looks when
	// it fails. A harness that could not see a late send would pass here too.
	test("a send one microtask after the hold is seen (control)", async () => {
		const run = await closeAtEachDepth(async (hold, onWire) => {
			await hold();
			await Promise.resolve();
			onWire();
		});

		expect(run.sentClosed.length).toBeGreaterThan(0);
		expect(run.closedFirst.length).toBeGreaterThan(0);
		expect(run.wired).toBe(MAX_DEPTH);
	});
});
