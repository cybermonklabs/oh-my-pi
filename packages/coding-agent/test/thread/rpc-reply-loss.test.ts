import { afterEach, describe, expect, it } from "bun:test";
import { errorText } from "@oh-my-pi/pi-utils";
import type { SubagentMainApi } from "../../src/thread/protocol";
import { RpcClosedError, type RpcEndpoint, type RpcFrame, RpcLink, type RpcMethod } from "../../src/thread/rpc";
import { SubagentWorker } from "../../src/thread/subagent-worker";
import type { MainReplyLossApi } from "../fixtures/rpc-reply-loss-main-worker";

type ProbeApi = { probe: RpcMethod<[], number> };

const workers: SubagentWorker[] = [];

afterEach(async () => {
	for (const worker of workers.splice(0)) {
		worker.terminate();
		await worker.ended;
	}
});

/** Two event-loop turns: an async handler's reply goes out in the turn after its result settles. */
async function settleTurns(): Promise<void> {
	for (let turn = 0; turn < 2; turn++) {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}
}

/** How `promise` settled within `ms`, as data: a call still waiting reads as pending. */
function settledWithin(promise: Promise<unknown>, ms: number): Promise<string> {
	const settled = promise.then(
		value => {
			return `resolved: ${errorText(value)}`;
		},
		(error: unknown) => {
			return error instanceof RpcClosedError ? "rejected: RpcClosedError" : `rejected: ${errorText(error)}`;
		},
	);
	return Promise.race([
		settled,
		Bun.sleep(ms).then(() => {
			return `pending after ${ms} ms`;
		}),
	]);
}

describe("an async reply that cannot be sent in any form", () => {
	it.each([
		{ name: "its third send fails", failures: 3, handlerThrows: false, abandonThrows: false },
		{
			// The error reply is sent in the call's own turn, so a throw the link let out would reach the transport.
			name: "the third send of an error reply fails and the endpoint's abandon throws",
			failures: 3,
			handlerThrows: true,
			abandonThrows: true,
		},
		{ name: "its third send succeeds", failures: 2, handlerThrows: false, abandonThrows: false },
	])("closes the link and abandons the endpoint only when $name", async row => {
		const { failures, handlerThrows, abandonThrows } = row;
		let attempts = 0;
		const frames: RpcFrame[] = [];
		const abandoned: string[] = [];
		const inbound: { receive?: (frame: RpcFrame) => void } = {};
		const endpoint: RpcEndpoint = {
			listen: listener => {
				inbound.receive = listener;
				return () => {
					inbound.receive = undefined;
				};
			},
			send: frame => {
				attempts++;
				if (attempts <= failures) throw new Error(`send ${attempts} failed`);
				frames.push(frame);
			},
			abandon: reason => {
				abandoned.push(reason);
				if (abandonThrows) throw new Error("transport already gone");
			},
		};
		const server = new RpcLink<ProbeApi, ProbeApi>(endpoint, { name: "reply-loss probe" });
		server.handle("probe", () => {
			if (handlerThrows) throw new Error("probe failed");
			return 7;
		});
		let escaped: unknown;
		let closed: boolean | undefined;
		try {
			inbound.receive?.({ t: "call", id: 41, m: "probe", a: [], raw: true });
			await settleTurns();
			closed = server.closed;
		} catch (error) {
			escaped = error;
		} finally {
			server.close();
		}

		const lost = failures === 3;
		expect({ attempts, sent: frames.map(frame => frame.t), abandoned, closed, escaped }).toEqual({
			attempts: 3,
			sent: lost ? [] : ["err"],
			abandoned: lost ? ["the reply to probe could not be sent: Error: send 3 failed"] : [],
			closed: lost,
			escaped: undefined,
		});
	});

	it("rejects main's call once the production worker endpoint abandons the link", async () => {
		// A worker whose link runs on the production worker endpoint, over a port that throws on every send of the
		// reply to a `ping` with a negative nonce. If this regresses, main's call waits for that reply forever and the
		// link stays open.
		const worker = new SubagentWorker({
			entry: new URL("../fixtures/rpc-reply-loss-worker.ts", import.meta.url),
			services: [],
		});
		workers.push(worker);
		await worker.ready;
		const healthy = await settledWithin(worker.link.call("ping", 17), 10_000);
		const lost = await settledWithin(worker.link.call("ping", -1), 10_000);

		expect({ healthy, lost, linkClosed: worker.link.closed, alive: worker.alive }).toEqual({
			healthy: "resolved: 17",
			lost: "rejected: RpcClosedError",
			linkClosed: true,
			alive: false,
		});
	}, 60_000);

	it("ends the worker once the production main endpoint cannot send its reply to the worker's call", async () => {
		// If this regresses, the worker's call waits for main's reply forever, and so does main's call that waits for it.
		const worker = new SubagentWorker({
			entry: new URL("../fixtures/rpc-reply-loss-main-worker.ts", import.meta.url),
			services: [],
		});
		workers.push(worker);
		await worker.ready;
		const link = worker.link as unknown as RpcLink<SubagentMainApi, MainReplyLossApi>;
		const healthy = await settledWithin(link.call("askMain", 17), 10_000);
		const descriptor = Object.getOwnPropertyDescriptor(Worker.prototype, "postMessage");
		const post = descriptor?.value;
		if (typeof post !== "function") throw new Error("Worker.prototype.postMessage is not a method");
		const lostReplies = new Set<unknown>();
		let failedSends = 0;
		Object.defineProperty(Worker.prototype, "postMessage", {
			configurable: true,
			writable: true,
			value(this: Worker, ...args: unknown[]): void {
				const [message] = args;
				if (typeof message === "object" && message !== null) {
					const kind: unknown = Reflect.get(message, "t");
					const id: unknown = Reflect.get(message, "id");
					// Main's reply to the worker's `ping` with a negative nonce, then each fallback for that reply.
					if (kind === "ok" && Reflect.get(message, "v") === -5) lostReplies.add(id);
					if ((kind === "ok" || kind === "err") && lostReplies.has(id)) {
						failedSends++;
						throw new Error("the worker's port is gone");
					}
				}
				Reflect.apply(post, this, args);
			},
		});
		let lost: string;
		let ended: string;
		try {
			lost = await settledWithin(link.call("askMain", -5), 10_000);
			ended = await Promise.race([
				worker.ended.then(() => {
					return "ended";
				}),
				Bun.sleep(15_000).then(() => {
					return "still running after 15000 ms";
				}),
			]);
		} finally {
			if (descriptor) Object.defineProperty(Worker.prototype, "postMessage", descriptor);
		}

		expect({ healthy, failedSends, lost, ended, linkClosed: worker.link.closed, alive: worker.alive }).toEqual({
			healthy: "resolved: 17",
			failedSends: 3,
			lost: "rejected: RpcClosedError",
			ended: "ended",
			linkClosed: true,
			alive: false,
		});
	}, 60_000);
});
