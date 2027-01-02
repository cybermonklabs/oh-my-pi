/**
 * A native judgment sends its own request, beside the provider chokepoint.
 * Awaiting a hold proves only that it was open when it answered: `/pause` can
 * engage in any microtask between that answer and the send, and the request
 * still goes out. The site keeps the promise of the hold only when it sends in
 * the same synchronous step as its last read.
 *
 * This sends one judgment per microtask depth, with a gate that closes that
 * many microtasks after the hold is first asked, and asks whether anything
 * reached the wire while the gate read closed.
 */
import { describe, expect, test } from "bun:test";
import { NativeJudge } from "../src/judgment/native";
import type { JudgmentRequest } from "../src/judgment/types";

/** Deep enough to reach past every microtask between a hold's answer and the send. */
const MAX_DEPTH = 24;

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
 * gate that closes `depth` microtasks after the hold is first asked.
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

const REQUEST = {
	state: "s",
	questions: { q: { type: "noul", instructions: "Question?" } },
} as unknown as JudgmentRequest;

function answered(): Response {
	return Response.json({
		choices: [{ message: { content: JSON.stringify({ answers: { q: { type: "noul", noul: 1 } } }) } }],
		usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
	});
}

describe("a native judgment goes out only while its hold reads open", () => {
	test("the judgment endpoint", async () => {
		const run = await closeAtEachDepth((hold, onWire) => {
			const judge = new NativeJudge({
				api: "typesafe",
				provider: "typesafe",
				model: "typesafe/jev-latest",
				baseUrl: "https://gateway.local",
				apiKey: "test",
				fetch: async () => {
					onWire();
					return answered();
				},
			});
			return judge.judge(REQUEST, { beforeDispatch: hold });
		});

		expect(run.sentClosed).toEqual([]);
		expect(run.closedFirst).toEqual([]);
		expect(run.wired).toBe(MAX_DEPTH);
	});

	// The control: a site that awaits its hold and sends one microtask later is
	// what the judgment must not be, and this run is how the check looks when it
	// fails. A harness that could not see a late send would pass there too.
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
