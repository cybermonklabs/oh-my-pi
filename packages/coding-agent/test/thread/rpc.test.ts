import { afterEach, describe, expect, it } from "bun:test";
import { MessageChannel, type MessagePort, receiveMessageOnPort } from "node:worker_threads";
import type { CounterProtocol, FixtureMainApi, FixtureWorkerApi } from "../fixtures/rpc-link-worker";
import {
	RpcClosedError,
	type RpcApi,
	RpcEncodeError,
	type RpcEndpoint,
	type RpcFrame,
	RpcLink,
	type RpcMethod,
	RpcTimeoutError,
	registerRpcError,
	rpcLossy,
	rpcSync,
} from "../../src/thread/rpc";

class FixtureFailure extends Error {
	constructor(message: string) {
		super(message);
		this.name = "FixtureFailure";
	}
}
registerRpcError("FixtureFailure", message => new FixtureFailure(message));

class Token {
	constructor(readonly id: string) {}
}

class Counter {
	count = 0;
}

let worker: Worker | undefined;
let channel: MessageChannel | undefined;

afterEach(() => {
	worker?.terminate();
	worker = undefined;
	channel?.port1.close();
	channel = undefined;
});

type LossyOwnerApi = { target: RpcMethod<[], (...args: unknown[]) => unknown> };

function portEndpoint(port: MessagePort): RpcEndpoint {
	return {
		send: frame => port.postMessage(frame),
		listen: handler => {
			const listener = (frame: RpcFrame): void => handler(frame);
			port.on("message", listener);
			return () => port.off("message", listener);
		},
	};
}

/** Two links on this thread; returns the importer's proxy for `fn`, exported by the other link. */
async function importLossy(fn: (...args: unknown[]) => void): Promise<(...args: unknown[]) => unknown> {
	const pair = new MessageChannel();
	channel = pair;
	const owner = new RpcLink<LossyOwnerApi, RpcApi>(portEndpoint(pair.port1), { name: "owner" });
	const importer = new RpcLink<RpcApi, LossyOwnerApi>(portEndpoint(pair.port2), { name: "importer" });
	owner.handle("target", () => rpcLossy(fn));
	return importer.call("target");
}

async function startFixture(): Promise<{
	link: RpcLink<FixtureMainApi, FixtureWorkerApi>;
	log: string[];
	tokens: Map<string, Token>;
}> {
	const spawned = new Worker(new URL("../fixtures/rpc-link-worker.ts", import.meta.url).href, { type: "module" });
	worker = spawned;
	const channel = new MessageChannel();
	const counter = new SharedArrayBuffer(4);
	const { promise: ready, resolve } = Promise.withResolvers<void>();
	const onReady = (event: MessageEvent): void => {
		if (event.data?.ready) {
			spawned.removeEventListener("message", onReady);
			resolve();
		}
	};
	spawned.addEventListener("message", onReady);
	spawned.postMessage({ sync: channel.port2, counter }, [channel.port2]);
	await ready;
	const link = new RpcLink<FixtureMainApi, FixtureWorkerApi>(
		{
			send: frame => spawned.postMessage(frame),
			listen: handler => {
				const listener = (event: MessageEvent<RpcFrame>): void => handler(event.data);
				spawned.addEventListener("message", listener);
				return () => spawned.removeEventListener("message", listener);
			},
		},
		{ name: "test", syncReplies: { port: channel.port1, counter: new Int32Array(counter) } },
	);
	const log: string[] = [];
	const tokens = new Map<string, Token>();
	link.codec<Token>({
		kind: "token",
		is: (value): value is Token => value instanceof Token,
		encode: token => token.id,
		decode: data => {
			const id = String(data);
			let token = tokens.get(id);
			if (!token) {
				token = new Token(id);
				tokens.set(id, token);
			}
			return token;
		},
	});
	link.handle("add", (a, b) => a + b);
	link.onNotify("log", line => {
		log.push(line);
	});
	link.handle("entries", () => [...log]);
	link.handle("fail", () => {
		const error = new FixtureFailure("main refused");
		// Retry/rotation policy classifies errors by a hidden id; it must survive the hop.
		Object.defineProperty(error, "errorId", { value: 7, enumerable: false });
		throw error;
	});
	link.handle("echoToken", token => token);
	link.handle("echo", value => value);
	link.exportClass<Counter, CounterProtocol>("counter", (value): value is Counter => value instanceof Counter, {
		increment: (counter, by) => {
			counter.count += by;
		},
		value: counter => counter.count,
	});
	link.handle("callBack", async callback => Number(await callback(4)));
	return { link, log, tokens };
}

describe("RpcLink", () => {
	it("serves a worker's sync call after every notification it sent earlier", async () => {
		const { link } = await startFixture();
		expect(await link.call("syncAfterNotify")).toEqual(["first", "second"]);
		expect(await link.call("syncAdd", 2, 40)).toBe(42);
	});

	it("fails a sync call at its own deadline and gives the next sync call its own reply, not the late one", async () => {
		// If this regresses, a worker whose short sync call (a forwarded YAML parse) timed
		// out on a busy main thread hangs on it instead, or takes main's late answer to it
		// as the reply to its next sync call (an agent list, a setting, a credential).
		const { link } = await startFixture();
		link.handle("stall", ms => {
			Bun.sleepSync(ms);
			return -1;
		});
		// Awaited, not `expect(…).rejects`, which waits on the promise without delivering
		// the worker messages this rejection arrives in.
		const timedOut = await link.call("stallWithin", 20, 300).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(timedOut).toBeInstanceOf(RpcTimeoutError);
		expect(await link.call("syncAdd", 20, 22)).toBe(42);
	});

	it("rebuilds registered error classes thrown by the remote handler", async () => {
		const { link } = await startFixture();
		expect(await link.call("callMainFailure")).toEqual({
			name: "FixtureFailure",
			message: "main refused",
			errorId: 7,
			idEnumerable: false,
		});
	});

	it("mirrors an abort and its reason onto the remote signal", async () => {
		const { link } = await startFixture();
		const controller = new AbortController();
		const observed = link.call("waitForAbort", controller.signal);
		controller.abort(new DOMException("stop now", "AbortError"));
		expect(await observed).toEqual({ name: "AbortError", message: "stop now" });
	});

	it("lets a worker call a main function synchronously only when it is marked sync", async () => {
		const { link } = await startFixture();
		expect(
			await link.call(
				"callbackKind",
				rpcSync((value: number) => value + 1),
			),
		).toBe("sync");
		expect(await link.call("callbackKind", (value: number) => value + 1)).toBe("async");
	});

	it("invokes worker callbacks from the main thread", async () => {
		const { link } = await startFixture();
		expect(await link.call("passCallback")).toBe(40);
	});

	it("decodes a codec value back to the sender's canonical object", async () => {
		const { link } = await startFixture();
		expect(await link.call("tokenRoundTrip")).toBe(true);
	});

	it("serves exported objects through one canonical proxy that travels back as the original", async () => {
		const { link } = await startFixture();
		const counter = new Counter();
		// The worker echoes its proxy to main; main must see the proxy decode back to its own counter.
		const seen: unknown[] = [];
		link.handle("echo", value => {
			seen.push(value);
			return value;
		});
		expect(await link.call("bumpCounter", counter)).toEqual({ value: 5, sameOnMain: true });
		expect(seen).toEqual([counter]);
		expect(counter.count).toBe(5);
	});

	it("returns a main function sent to the worker as the same function object", async () => {
		const { link } = await startFixture();
		const fn = (): number => 1;
		expect(await link.call("returnArg", fn)).toBe(fn);
	});

	it("refuses class instances without a codec at the sender", async () => {
		const { link } = await startFixture();
		class Live {
			readonly handle = 1;
		}
		await expect(link.call("accept", new Live())).rejects.toBeInstanceOf(RpcEncodeError);
	});

	it("delivers one object passed in several lossy argument positions as one object", async () => {
		const received: unknown[][] = [];
		const target = await importLossy((...args) => {
			received.push(args);
		});
		class Box {
			constructor(readonly inner: object) {}
		}
		const shared = { n: 1 };
		const box = new Box(shared);
		await target(shared, shared, box, box);
		const [first, second, boxA, boxB] = received[0] ?? [];
		expect(first).toEqual({ n: 1 });
		expect(second).toBe(first);
		expect(boxB).toBe(boxA);
		expect(Reflect.get(boxA ?? {}, "inner")).toBe(first);
	});

	it("copies an own __proto__ field as data in lossy arguments", async () => {
		const received: unknown[][] = [];
		const target = await importLossy((...args) => {
			received.push(args);
		});
		class Holder {
			constructor() {
				Object.defineProperty(this, "__proto__", {
					value: { fromClass: true },
					enumerable: true,
					writable: true,
					configurable: true,
				});
			}
		}
		const parsed: unknown = JSON.parse('{"__proto__":{"fromJson":true},"ok":1}');
		await target(parsed, new Holder());
		const [record, holder] = received[0] ?? [];
		const expectOwnProtoField = (value: unknown, field: object): void => {
			if (typeof value !== "object" || value === null) throw new Error("argument did not arrive as an object");
			expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
			expect(Object.getOwnPropertyDescriptor(value, "__proto__")?.value).toEqual(field);
		};
		expectOwnProtoField(record, { fromJson: true });
		expectOwnProtoField(holder, { fromClass: true });
		expect(Reflect.get(record ?? {}, "ok")).toBe(1);
	});

	it("round-trips user records carrying the __rpc marker key", async () => {
		const markers = ["fn", "sig", "p", "obj", "back", "err", "codec", "graph", "esc", "arbitrary"];
		const sample = (): unknown => ({
			top: markers.map(marker => ({ __rpc: marker, id: 1, kind: "k", v: [1], data: { __rpc: marker } })),
			nested: { deep: [{ __rpc: "fn", sync: true, lossy: false, id: 0 }] },
		});
		const pair = new MessageChannel();
		channel = pair;
		type EchoApi = { echo: RpcMethod<[unknown], unknown> };
		const owner = new RpcLink<EchoApi, RpcApi>(portEndpoint(pair.port1), { name: "owner" });
		const caller = new RpcLink<RpcApi, EchoApi>(portEndpoint(pair.port2), { name: "caller" });
		const seen: unknown[] = [];
		owner.handle("echo", value => {
			seen.push(value);
			return value;
		});
		for (const marker of markers) {
			const record = { __rpc: marker, payload: 1 };
			expect(await caller.call("echo", record)).toEqual({ __rpc: marker, payload: 1 });
		}
		expect(await caller.call("echo", sample())).toEqual(sample());
		expect(seen.at(-1)).toEqual(sample());

		const received: unknown[][] = [];
		const target = await importLossy((...args) => {
			received.push(args);
		});
		await target(sample(), { __rpc: "obj", id: 7 });
		expect(received[0]).toEqual([sample(), { __rpc: "obj", id: 7 }]);
		// Shared and cyclic marker-bearing records take the graph decode path.
		const shared: Record<string, unknown> = { __rpc: "back", id: 3 };
		shared.self = shared;
		await target(shared, { ref: shared });
		const [graphFirst, graphSecond] = received[1] ?? [];
		expect(Reflect.get(graphFirst ?? {}, "__rpc")).toBe("back");
		expect(Reflect.get(graphFirst ?? {}, "self")).toBe(graphFirst);
		expect(Reflect.get(graphSecond ?? {}, "ref")).toBe(graphFirst);
	});

	it("rejects pending calls when the link closes", async () => {
		const { link } = await startFixture();
		const pending = link.call("hang");
		link.close("worker exited");
		await expect(pending).rejects.toBeInstanceOf(RpcClosedError);
	});
});

type MemberSApi = { probe: RpcMethod<[], unknown> };

const syncProbe = { t: "sync", id: 41, m: "probe", a: [], raw: true } satisfies RpcFrame;
const unprintable = "[unprintable thrown value]";

function caught(run: () => unknown): unknown {
	try {
		run();
	} catch (error) {
		return error;
	}
	return undefined;
}

function withErrorDeleted(run: () => void): void {
	const descriptor = Object.getOwnPropertyDescriptor(globalThis, "Error");
	if (!descriptor || !Reflect.deleteProperty(globalThis, "Error")) {
		throw new Error("fixture could not delete global Error");
	}
	try {
		run();
	} finally {
		Object.defineProperty(globalThis, "Error", descriptor);
	}
}

function openReplyProbe(handler: () => unknown) {
	const { port1, port2 } = new MessageChannel();
	const counter = new Int32Array(new SharedArrayBuffer(4));
	const asyncFrames: RpcFrame[] = [];
	let receive: ((frame: RpcFrame) => void) | undefined;
	const server = new RpcLink<MemberSApi, RpcApi>(
		{
			listen: listener => {
				receive = listener;
				return () => {
					receive = undefined;
				};
			},
			send: frame => {
				asyncFrames.push(frame);
			},
		},
		{ name: "serve probe", syncReplies: { port: port1, counter } },
	);
	server.handle("probe", handler);
	function deliver(frame: RpcFrame): void {
		if (!receive) throw new Error("fixture listener was absent");
		receive(frame);
	}
	return {
		port: port1,
		counter,
		asyncFrames,
		deliver,
		readReplies(): unknown[] {
			const replies: unknown[] = [];
			for (let received = receiveMessageOnPort(port2); received; received = receiveMessageOnPort(port2)) {
				replies.push(received.message);
			}
			return replies;
		},
		callWithoutError() {
			let escaped: unknown;
			const caller = new RpcLink<RpcApi, MemberSApi>(
				{
					listen: () => () => {},
					send: frame => {
						withErrorDeleted(() => {
							escaped = caught(() => deliver(frame));
						});
						// callSync drains and decodes its real reply port after Error has been restored.
					},
				},
				{ name: "call probe", sync: { port: port2, counter }, syncTimeoutMs: 12 },
			);
			try {
				const failure = caught(() => caller.callSync("probe"));
				return { failure, escaped };
			} finally {
				caller.close();
			}
		},
		[Symbol.dispose]() {
			server.close();
			port1.close();
			port2.close();
		},
	};
}

function fallbackReply(message: string) {
	return { id: 41, ok: false, e: { __rpc: "err", name: "Error", message, stack: undefined } };
}

function ordinaryProbeError(): Error {
	const error = new Error("ordinary");
	error.stack = "fixed stack";
	// Bun adds source coordinates to Error objects. Use deterministic metadata on the wire.
	for (const key of ["originalLine", "originalColumn", "line", "column", "sourceURL"]) {
		Reflect.deleteProperty(error, key);
	}
	Object.defineProperty(error, "errorId", { value: 7 });
	Object.defineProperty(error, "category", { value: "fixture", enumerable: true });
	return error;
}

const ordinaryReply = {
	id: 41,
	ok: false,
	e: {
		__rpc: "err",
		name: "Error",
		message: "ordinary",
		stack: "fixed stack",
		hidden: { errorId: 7 },
		props: { category: "fixture" },
	},
};

function failFirstPost(port: MessagePort, error: Error) {
	const post = port.postMessage.bind(port);
	let attempts = 0;
	port.postMessage = message => {
		if (++attempts === 1) throw error;
		post(message);
	};
	return () => attempts;
}

describe("member S", () => {
	it("replies once when the sync handler error has a throwing message getter", () => {
		const unreadable = new Error("read message");
		const error = Object.defineProperty(new Error(), "message", {
			get() {
				throw unreadable;
			},
		});
		using probe = openReplyProbe(() => {
			throw error;
		});
		const escaped = caught(() => probe.deliver(syncProbe));
		expect({ replies: probe.readReplies(), counter: probe.counter[0], escaped }).toStrictEqual({
			replies: [fallbackReply(unprintable)],
			counter: 1,
			escaped: undefined,
		});
	});

	it("callSync decodes the handler failure with Error deleted on the server", () => {
		const error = new Error("ordinary");
		using probe = openReplyProbe(() => {
			throw error;
		});
		const { failure, escaped } = probe.callWithoutError();
		expect(failure).toBeInstanceOf(Error);
		expect({
			failure: failure instanceof Error ? { name: failure.name, message: failure.message } : failure,
			counter: probe.counter[0],
			extraReplies: probe.readReplies(),
			escaped,
		}).toStrictEqual({
			failure: { name: "Error", message: "Error: ordinary" },
			counter: 1,
			extraReplies: [],
			escaped: undefined,
		});
	});

	it("callSync decodes the original post failure with Error deleted on the server", () => {
		const error = new Error("ordinary");
		using probe = openReplyProbe(() => 7);
		const attempts = failFirstPost(probe.port, error);
		const { failure, escaped } = probe.callWithoutError();
		expect(failure).toBeInstanceOf(Error);
		// A failed retry can still advance the counter while returning the wrong error text.
		expect({
			failure: failure instanceof Error ? { name: failure.name, message: failure.message } : failure,
			counter: probe.counter[0],
			extraReplies: probe.readReplies(),
			escaped,
			attempts: attempts(),
		}).toStrictEqual({
			failure: { name: "Error", message: "Error: ordinary" },
			counter: 1,
			extraReplies: [],
			escaped: undefined,
			attempts: 2,
		});
	});

	it("replies once when the sync handler error inherits a throwing cause getter", () => {
		const error = new Error("ordinary");
		const unreadable = new Error("read inherited cause");
		using probe = openReplyProbe(() => {
			throw error;
		});
		const descriptor = Object.getOwnPropertyDescriptor(Error.prototype, "cause");
		Object.defineProperty(Error.prototype, "cause", {
			configurable: true,
			get() {
				throw unreadable;
			},
		});
		let escaped: unknown;
		try {
			escaped = caught(() => probe.deliver(syncProbe));
		} finally {
			if (descriptor) Object.defineProperty(Error.prototype, "cause", descriptor);
			else Reflect.deleteProperty(Error.prototype, "cause");
		}
		expect({ replies: probe.readReplies(), counter: probe.counter[0], escaped }).toStrictEqual({
			replies: [fallbackReply("Error: ordinary")],
			counter: 1,
			escaped: undefined,
		});
	});

	it("delivers a failure on the third post after real MessagePort clone failures", () => {
		const error = Object.defineProperty(ordinaryProbeError(), "name", { value: () => "uncloneable" });
		let reads = 0;
		using probe = openReplyProbe(() => ({
			get data() {
				// The encoder sees a cloneable value on its read. The port's clone then throws.
				if (++reads > 1) throw error;
				return 7;
			},
		}));
		const post = probe.port.postMessage.bind(probe.port);
		let attempts = 0;
		probe.port.postMessage = message => {
			attempts++;
			post(message);
		};
		const escaped = caught(() => probe.deliver(syncProbe));
		expect({ replies: probe.readReplies(), counter: probe.counter[0], escaped, reads, attempts }).toStrictEqual({
			replies: [fallbackReply("DataCloneError: The object can not be cloned.")],
			counter: 1,
			escaped: undefined,
			reads: 2,
			attempts: 3,
		});
	});

	it("times out without an uncaught exception in the SubagentWorker listener when all sends throw", async () => {
		const fixture = `${import.meta.dir}/../fixtures/rpc-sync-send-failure.ts`;
		const child = Bun.spawn([process.execPath, fixture], { stdout: "pipe", stderr: "pipe" });
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect(exitCode, stderr).toBe(0);
		expect(JSON.parse(stdout)).toStrictEqual({
			counter: 1,
			attempts: [true, false, false],
			healthy: { value: 17, errorName: null, queuedReply: false, uncaught: [] },
			failed: { value: null, errorName: "RpcTimeoutError", queuedReply: false, uncaught: [] },
			mainUncaught: [],
		});
	});

	it("advances the sync reply counter when the error getter replaces Atomics.add and Atomics.notify", () => {
		const { add, notify } = Atomics;
		const readFailure = new Error("read message");
		const addFailure = new Error("replaced Atomics.add");
		const notifyFailure = new Error("replaced Atomics.notify");
		const error = Object.defineProperty(new Error(), "message", {
			get() {
				Atomics.add = () => {
					throw addFailure;
				};
				Atomics.notify = () => {
					throw notifyFailure;
				};
				throw readFailure;
			},
		});
		using probe = openReplyProbe(() => {
			throw error;
		});
		let escaped: unknown;
		try {
			escaped = caught(() => probe.deliver(syncProbe));
		} finally {
			Atomics.add = add;
			Atomics.notify = notify;
		}
		expect({ replies: probe.readReplies(), counter: probe.counter[0], escaped }).toStrictEqual({
			replies: [fallbackReply(unprintable)],
			counter: 1,
			escaped: undefined,
		});
	});

	it("preserves the ordinary handler error reply bytes and shape", () => {
		const error = ordinaryProbeError();
		using probe = openReplyProbe(() => {
			throw error;
		});
		probe.deliver(syncProbe);
		const replies = probe.readReplies();
		expect(replies).toStrictEqual([ordinaryReply]);
		expect(JSON.stringify(replies)).toBe(JSON.stringify([ordinaryReply]));
		expect(probe.counter[0]).toBe(1);
	});

	it("preserves the ordinary first-post error reply bytes and shape on retry", () => {
		using probe = openReplyProbe(() => 7);
		const attempts = failFirstPost(probe.port, ordinaryProbeError());
		probe.deliver(syncProbe);
		const replies = probe.readReplies();
		expect(replies).toStrictEqual([ordinaryReply]);
		expect(JSON.stringify(replies)).toBe(JSON.stringify([ordinaryReply]));
		expect({ attempts: attempts(), counter: probe.counter[0] }).toStrictEqual({ attempts: 2, counter: 1 });
	});

	it("looks up the retry postMessage before reading the error message", () => {
		using probe = openReplyProbe(() => 7);
		const replacementFailure = new Error("replacement postMessage");
		const error = Object.defineProperty(ordinaryProbeError(), "message", {
			get() {
				probe.port.postMessage = () => {
					throw replacementFailure;
				};
				return "ordinary";
			},
		});
		const attempts = failFirstPost(probe.port, error);
		probe.deliver(syncProbe);
		expect({ replies: probe.readReplies(), attempts: attempts(), counter: probe.counter[0] }).toStrictEqual({
			replies: [ordinaryReply],
			attempts: 2,
			counter: 1,
		});
	});

	it("known limit: conversions outside the evidence scope are not guarded", () => {
		const unreadable = new Error("read async message");
		const error = Object.defineProperty(new Error(), "message", {
			get() {
				throw unreadable;
			},
		});
		using probe = openReplyProbe(() => {
			throw error;
		});
		const escaped = caught(() => probe.deliver({ ...syncProbe, t: "call" }));
		expect(escaped).toBe(unreadable);
		expect(probe.asyncFrames).toStrictEqual([]);
		expect(probe.readReplies()).toStrictEqual([]);
		expect(probe.counter[0]).toBe(0);
	});
});
