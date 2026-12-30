/**
 * A synchronous call blocks its caller's thread until the reply comes, so no timer of that thread can say a long
 * wait: the call's own wait loop says it (`RpcLinkOptions.syncWaits` in `thread/rpc.ts`). Each slice of the wait
 * ends by the next time the call is due to be said, with or without a death word, and so does each slice of the
 * liveness probe after a missed deadline, during which the call still waits.
 *
 * No other end answers these calls: each waits out its deadline, which is what makes it long.
 */
import { describe, expect, it, vi } from "bun:test";
import { MessageChannel } from "node:worker_threads";
import { type RpcEndpoint, RpcLink, type RpcMethod, type RpcSyncWaits } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import { logger } from "@oh-my-pi/pi-utils";

type FarApi = { slow: RpcMethod<[], void>; ping: RpcMethod<[nonce: number], number> };

/** An endpoint whose frames go nowhere: no call on it is ever answered. */
const silent: RpcEndpoint = { send: () => {}, listen: () => () => {} };

/** What the link's sayer saw: when each line was due (ms after the call began), each begin, and each end. */
function recorder(everyMs: number, started: () => number, failing = false) {
	const seen = { says: [] as number[], begins: [] as unknown[][], ends: 0 };
	const waits: RpcSyncWaits = {
		everyMs: () => everyMs,
		begin: (method, args) => {
			seen.begins.push([method, [...args]]);
			if (failing) throw new Error("the sayer failed");
			return {
				say: () => seen.says.push(Math.round(performance.now() - started())),
				end: () => seen.ends++,
			};
		},
	};
	return { seen, waits };
}

/** The largest gap between consecutive lines, the first counted from the call's start. */
function largestGap(says: readonly number[]): number {
	let previous = 0;
	let largest = 0;
	for (const at of says) {
		largest = Math.max(largest, at - previous);
		previous = at;
	}
	return largest;
}

/** Run `call`, returning the name of what it threw. */
function thrownBy(call: () => unknown): string | undefined {
	try {
		call();
		return undefined;
	} catch (error) {
		return error instanceof Error ? error.name : String(error);
	}
}

describe("a synchronous call that waits long", () => {
	it("is said at each interval from its wait loop, with no death word", () => {
		let started = 0;
		const { seen, waits } = recorder(100, () => started);
		const channel = new MessageChannel();
		const link = new RpcLink<Record<string, never>, FarApi>(silent, {
			name: "near",
			sync: { port: channel.port1, counter: new Int32Array(new SharedArrayBuffer(4)) },
			syncTimeoutMs: 650,
			syncWaits: waits,
		});
		started = performance.now();
		const thrown = thrownBy(() => link.callSync("slow"));
		link.close();
		channel.port1.close();
		expect({
			thrown,
			said: seen.says.length >= 5,
			onTime: largestGap(seen.says) < 250,
			begins: seen.begins,
			ends: seen.ends,
		}).toEqual({
			thrown: "RpcTimeoutError",
			said: true,
			onTime: true,
			begins: [["slow", []]],
			ends: 1,
		});
	});

	it("goes on being said through the liveness probe after it missed its deadline", () => {
		let started = 0;
		const { seen, waits } = recorder(100, () => started);
		const channel = new MessageChannel();
		const death = new Int32Array(new SharedArrayBuffer(4));
		const link = new RpcLink<Record<string, never>, FarApi>(silent, {
			name: "near",
			sync: { port: channel.port1, counter: new Int32Array(new SharedArrayBuffer(4)) },
			syncTimeoutMs: 250,
			death,
			syncProbe: { method: "ping", boundMs: 600 },
			syncWaits: waits,
		});
		started = performance.now();
		const thrown = thrownBy(() => link.callSync("slow"));
		link.close();
		channel.port1.close();
		// The deadline passed at 250 ms; the probe waited 600 ms more, unanswered.
		const duringProbe = seen.says.filter(at => at > 300);
		expect({
			thrown: thrown !== undefined,
			probeUnanswered: Atomics.load(death, 0) === 1,
			saidDuringProbe: duringProbe.length >= 4,
			onTime: largestGap(seen.says) < 250,
			ends: seen.ends,
		}).toEqual({
			thrown: true,
			probeUnanswered: true,
			saidDuringProbe: true,
			onTime: true,
			ends: 1,
		});
	});

	// The control of the rows above: a call that ends before its interval is never said, and its sayer never begins.
	it("is not said when it ends before the interval", () => {
		let started = 0;
		const { seen, waits } = recorder(1_000, () => started);
		const channel = new MessageChannel();
		const link = new RpcLink<Record<string, never>, FarApi>(silent, {
			name: "near",
			sync: { port: channel.port1, counter: new Int32Array(new SharedArrayBuffer(4)) },
			syncTimeoutMs: 120,
			syncWaits: waits,
		});
		started = performance.now();
		const thrown = thrownBy(() => link.callSync("slow"));
		link.close();
		channel.port1.close();
		expect({ thrown, seen }).toEqual({ thrown: "RpcTimeoutError", seen: { says: [], begins: [], ends: 0 } });
	});

	it("still ends with its own outcome when its sayer fails, and says that the sayer failed", () => {
		let started = 0;
		const { seen, waits } = recorder(100, () => started, true);
		const channel = new MessageChannel();
		const link = new RpcLink<Record<string, never>, FarApi>(silent, {
			name: "near",
			sync: { port: channel.port1, counter: new Int32Array(new SharedArrayBuffer(4)) },
			syncTimeoutMs: 350,
			syncWaits: waits,
		});
		const warn = vi.spyOn(logger, "warn");
		try {
			started = performance.now();
			const thrown = thrownBy(() => link.callSync("slow"));
			const sayerFailed = warn.mock.calls.filter(([message]) => message === "RPC sync wait could not say itself");
			expect({ thrown, sayerFailed: sayerFailed.length >= 2, begins: seen.begins.length >= 2 }).toEqual({
				thrown: "RpcTimeoutError",
				sayerFailed: true,
				begins: true,
			});
		} finally {
			warn.mockRestore();
			link.close();
			channel.port1.close();
		}
	});
});

type LookupApi = { lookup: RpcMethod<[string], string>; ping: RpcMethod<[number], number> };

/**
 * A held lookup that misses its deadline on a link whose other end lives (it answers the liveness probe and every
 * other lookup), then a second lookup: what each call ended with, the probes sent, the death word, what the sayer
 * saw, and each warning that the interval could not be read.
 */
function heldThenAnswered(everyMs: () => number) {
	const channel = new MessageChannel();
	const counter = new Int32Array(new SharedArrayBuffer(4));
	const death = new Int32Array(new SharedArrayBuffer(4));
	const seen = { begins: [] as unknown[], says: 0, ends: 0, probes: 0 };
	const endpoint: RpcEndpoint = {
		listen: () => () => {},
		send: frame => {
			if (frame.t !== "sync" || frame.a[0] === "held") return;
			if (frame.m === "ping") seen.probes++;
			const value = frame.m === "ping" ? frame.a[0] : `answer:${String(frame.a[0])}`;
			channel.port2.postMessage({ id: frame.id, ok: true, raw: true, v: value });
			Atomics.add(counter, 0, 1);
			Atomics.notify(counter, 0);
		},
	};
	const link = new RpcLink<Record<string, never>, LookupApi>(endpoint, {
		name: "near",
		sync: { port: channel.port1, counter },
		death,
		syncTimeoutMs: 220,
		syncProbe: { method: "ping", boundMs: 300 },
		syncWaits: {
			everyMs,
			begin: (_method, args) => {
				seen.begins.push(args[0]);
				return { say: () => void seen.says++, end: () => void seen.ends++ };
			},
		},
	});
	const warn = vi.spyOn(logger, "warn");
	try {
		const held = thrownBy(() => link.callSync("lookup", "held"));
		let next: string;
		try {
			next = link.callSync("lookup", "control");
		} catch (error) {
			next = `threw: ${error instanceof Error ? error.message : String(error)}`;
		}
		const unread = warn.mock.calls.filter(([message]) => message === "RPC sync wait could not read its interval");
		return { held, next, probes: seen.probes, death: Atomics.load(death, 0), seen, unread: unread.length };
	} finally {
		warn.mockRestore();
		link.close();
		channel.port1.close();
		channel.port2.close();
	}
}

describe("the interval reader of a synchronous call's wait", () => {
	// The control: with a reader that answers, the held call misses its deadline, the probe finds the other end
	// alive, the call alone fails, and the next call gets its answer; the held call is said from its wait loop.
	it("control: a reader that answers leaves each call its own outcome, and the held call is said", () => {
		const result = heldThenAnswered(() => 40);
		expect({
			...result,
			seen: { begins: result.seen.begins, said: result.seen.says >= 2, ends: result.seen.ends },
		}).toEqual({
			held: "RpcTimeoutError",
			next: "answer:control",
			probes: 1,
			death: 0,
			seen: { begins: ["held"], said: true, ends: 1 },
			unread: 0,
		});
	});

	// Before the fix the reader ran outside any catch, after the request was sent: the held call threw the reader's
	// error, sent no probe, and the next call's answer was replaced by it.
	it("a reader that throws costs only its reading: each call keeps its own outcome, and the failure is said", () => {
		const result = heldThenAnswered(() => {
			throw new Error("the row's interval reader failed");
		});
		expect({ held: result.held, next: result.next, probes: result.probes, death: result.death }).toEqual({
			held: "RpcTimeoutError",
			next: "answer:control",
			probes: 1,
			death: 0,
		});
		// Each call read its interval once as it began; the held call's wait is due at the fallback (5 s), past its
		// deadline, so it is never said.
		expect({ unread: result.unread >= 2, begins: result.seen.begins }).toEqual({ unread: true, begins: [] });
	});
});
