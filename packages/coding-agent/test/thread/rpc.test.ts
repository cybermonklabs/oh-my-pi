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
	registerRpcError,
	rpcLossy,
	rpcNote,
	rpcSync,
} from "../../src/thread/rpc";
import { spawnLinkedWorker } from "../helpers/t-coding-agen-34";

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

/** Exported under its own kind, so the worker builds a `remoteClass` proxy for it. */
class Tally {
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
type NoteOwnerApi = { target: RpcMethod<[], (label: string) => void>; seen: RpcMethod<[], string[]> };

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
	const spawned = await spawnLinkedWorker<FixtureMainApi, FixtureWorkerApi>(
		new URL("../fixtures/rpc-link-worker.ts", import.meta.url),
		"test",
	);
	worker = spawned.worker;
	const link = spawned.link;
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
	it("round-trips worker calls: sync after notifications, error classes, abort reasons, callbacks, codecs", async () => {
		const { link } = await startFixture();
		// A worker's sync call is served after every notification it sent earlier.
		expect(await link.call("syncAfterNotify")).toEqual(["first", "second"]);
		expect(await link.call("syncAdd", 2, 40)).toBe(42);
		// Registered error classes thrown by the remote handler are rebuilt, hidden id included.
		expect(await link.call("callMainFailure")).toEqual({
			name: "FixtureFailure",
			message: "main refused",
			errorId: 7,
			idEnumerable: false,
		});
		const controller = new AbortController();
		const observed = link.call("waitForAbort", controller.signal);
		controller.abort(new DOMException("stop now", "AbortError"));
		expect(await observed).toEqual({ name: "AbortError", message: "stop now" });
		// A worker calls a main function synchronously only when it is marked sync.
		expect(
			await link.call(
				"callbackKind",
				rpcSync((value: number) => value + 1),
			),
		).toBe("sync");
		expect(await link.call("callbackKind", (value: number) => value + 1)).toBe("async");
		expect(await link.call("passCallback")).toBe(40);
		// A codec value decodes back to the sender's canonical object.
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

	it("forwards remoteClass members in link order, reads getters live, and keeps the handle private", async () => {
		const { link } = await startFixture();
		link.exportClass<Tally, CounterProtocol>("forwarded-counter", (value): value is Tally => value instanceof Tally, {
			increment: (counter, by) => {
				counter.count += by;
			},
			value: counter => counter.count,
		});
		const counter = new Tally();
		// The getter sees the notification sent just before it; nothing on the proxy exposes the remote.
		expect(await link.call("bumpForwarded", counter)).toEqual({ before: 5, after: 6, exposesRemote: false });
		expect(counter.count).toBe(6);
	});

	it("returns a main function as the same object and refuses class instances without a codec", async () => {
		const { link } = await startFixture();
		const fn = (): number => 1;
		expect(await link.call("returnArg", fn)).toBe(fn);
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

	it("calls a function marked rpcNote with a notification, served before the caller's next call", async () => {
		const pair = new MessageChannel();
		channel = pair;
		const seen: string[] = [];
		const owner = new RpcLink<NoteOwnerApi, RpcApi>(portEndpoint(pair.port1), { name: "owner" });
		owner.handle("target", () =>
			rpcNote((label: string) => {
				seen.push(label);
			}),
		);
		owner.handle("seen", () => [...seen]);
		const sent: string[] = [];
		const endpoint = portEndpoint(pair.port2);
		const importer = new RpcLink<RpcApi, NoteOwnerApi>(
			{
				send: frame => {
					sent.push(frame.t);
					endpoint.send(frame);
				},
				listen: endpoint.listen,
			},
			{ name: "importer" },
		);
		const note = await importer.call("target");
		sent.length = 0;
		const returned: unknown = note("first");
		expect(returned).toBeUndefined();
		expect(await importer.call("seen")).toEqual(["first"]);
		expect(sent).toEqual(["note", "call"]);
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

	it("settles a promise passed several times while pending, and again after it settled", async () => {
		const pair = new MessageChannel();
		channel = pair;
		type OwnerApi = { written: RpcMethod<[], { settled: Promise<string> }> };
		const owner = new RpcLink<OwnerApi, RpcApi>(portEndpoint(pair.port1), { name: "owner" });
		const importer = new RpcLink<RpcApi, OwnerApi>(portEndpoint(pair.port2), { name: "importer" });
		const { promise, resolve } = Promise.withResolvers<string>();
		owner.handle("written", () => ({ settled: promise }));

		const first = await importer.call("written");
		const second = await importer.call("written");
		resolve("head");

		expect(await Promise.all([first.settled, second.settled])).toEqual(["head", "head"]);
		expect(await (await importer.call("written")).settled).toBe("head");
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
});

const asyncProbe = { ...syncProbe, t: "call" } satisfies RpcFrame;

function unreadableMessageError(): Error {
	const unreadable = new Error("read async message");
	return Object.defineProperty(new Error(), "message", {
		get() {
			throw unreadable;
		},
	});
}

/** A server link whose endpoint throws each of `sendFailures` in turn before it records frames. */
function openAsyncProbe(handler: () => unknown, sendFailures: Error[] = []) {
	const frames: RpcFrame[] = [];
	let attempts = 0;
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
				const failure = sendFailures[attempts++];
				if (failure) throw failure;
				frames.push(frame);
			},
		},
		{ name: "async probe" },
	);
	server.handle("probe", handler);
	return {
		frames,
		attempts: () => attempts,
		deliver(): unknown {
			if (!receive) throw new Error("fixture listener was absent");
			const listener = receive;
			return caught(() => listener(asyncProbe));
		},
		[Symbol.dispose]() {
			server.close();
		},
	};
}

/**
 * Lets promise reactions run for two event-loop turns, with no wall-clock wait. bun test fails the running test on
 * any rejection left unhandled meanwhile, so a reply path that throws inside a promise reaction fails here too.
 */
async function settleTurns(): Promise<void> {
	for (let turn = 0; turn < 2; turn++) {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}
}

function asyncFallback(message: string) {
	return { t: "err" as const, id: 41, e: fallbackReply(message).e };
}

describe("async reply", () => {
	it("replies once when the handler throws an error with a throwing message getter", async () => {
		const error = unreadableMessageError();
		using probe = openAsyncProbe(() => {
			throw error;
		});
		const escaped = probe.deliver();
		await settleTurns();
		expect({ frames: probe.frames, escaped }).toStrictEqual({
			frames: [asyncFallback(unprintable)],
			escaped: undefined,
		});
	});

	it("replies once when the handler rejects with an error with a throwing message getter", async () => {
		const error = unreadableMessageError();
		using probe = openAsyncProbe(() => Promise.reject(error));
		const escaped = probe.deliver();
		await settleTurns();
		expect({ frames: probe.frames, escaped }).toStrictEqual({
			frames: [asyncFallback(unprintable)],
			escaped: undefined,
		});
	});

	it("replies once when the handler returns a promise whose constructor getter throws", async () => {
		const failure = ordinaryProbeError();
		const returned = Object.defineProperty(Promise.resolve(7), "constructor", {
			get() {
				throw failure;
			},
		});
		using probe = openAsyncProbe(() => returned);
		const escaped = probe.deliver();
		await settleTurns();
		expect({ frames: probe.frames, escaped }).toStrictEqual({
			frames: [{ t: "err" as const, id: 41, e: ordinaryReply.e }],
			escaped: undefined,
		});
	});

	it("replies once when the handler returns a promise whose then calls both callbacks", async () => {
		const returned = Object.defineProperty(Promise.resolve(7), "then", {
			value(onFulfilled?: (value: number) => unknown, onRejected?: (reason: unknown) => unknown) {
				onFulfilled?.(7);
				onRejected?.(ordinaryProbeError());
				return Promise.resolve();
			},
		});
		using probe = openAsyncProbe(() => returned);
		const escaped = probe.deliver();
		await settleTurns();
		expect({ frames: probe.frames, escaped }).toStrictEqual({
			frames: [{ t: "ok" as const, id: 41, v: 7, raw: true }],
			escaped: undefined,
		});
	});

	it("sends the second send failure's text when the result and its error reply both fail to send", async () => {
		using probe = openAsyncProbe(() => 7, [ordinaryProbeError(), new Error("second send")]);
		probe.deliver();
		await settleTurns();
		expect({ frames: probe.frames, attempts: probe.attempts() }).toStrictEqual({
			frames: [asyncFallback("Error: second send")],
			attempts: 3,
		});
	});

	it("gives up after three sends without throwing or leaving a rejection unhandled", async () => {
		using probe = openAsyncProbe(
			() => Promise.reject(unreadableMessageError()),
			[new Error("first send"), new Error("second send"), new Error("third send")],
		);
		const escaped = probe.deliver();
		await settleTurns();
		expect({ frames: probe.frames, attempts: probe.attempts(), escaped }).toStrictEqual({
			frames: [],
			attempts: 3,
			escaped: undefined,
		});
	});

	it("rejects the caller's call instead of leaving it pending", async () => {
		// Two links joined in process; like a MessagePort, the transport reports what a listener throws.
		const listeners: Array<(frame: RpcFrame) => void> = [];
		const listenerErrors: unknown[] = [];
		const endpoint = (side: 0 | 1): RpcEndpoint => ({
			listen: listener => {
				listeners[side] = listener;
				return () => {};
			},
			send: frame => {
				try {
					listeners[1 - side]?.(frame);
				} catch (error) {
					listenerErrors.push(error);
				}
			},
		});
		const server = new RpcLink<MemberSApi, RpcApi>(endpoint(0), { name: "server" });
		const caller = new RpcLink<RpcApi, MemberSApi>(endpoint(1), { name: "caller" });
		const error = unreadableMessageError();
		server.handle("probe", () => {
			throw error;
		});
		let outcome = "pending";
		try {
			caller.call("probe").then(
				() => {
					outcome = "resolved";
				},
				(failure: unknown) => {
					outcome = failure instanceof Error ? `rejected: ${failure.message}` : "rejected: non-error";
				},
			);
			await settleTurns();
			expect({ outcome, listenerErrors }).toStrictEqual({
				outcome: `rejected: ${unprintable}`,
				listenerErrors: [],
			});
		} finally {
			caller.close();
			server.close();
		}
	});

	it("keeps the ordinary error reply and a result that sends on the second try", async () => {
		const error = ordinaryProbeError();
		using failing = openAsyncProbe(() => {
			throw error;
		});
		using retried = openAsyncProbe(() => 7, [ordinaryProbeError()]);
		failing.deliver();
		retried.deliver();
		await settleTurns();
		const ordinaryFrame = { t: "err" as const, id: 41, e: ordinaryReply.e };
		expect({ failing: failing.frames, retried: retried.frames }).toStrictEqual({
			failing: [ordinaryFrame],
			retried: [ordinaryFrame],
		});
		expect(JSON.stringify(failing.frames)).toBe(JSON.stringify([ordinaryFrame]));
	});
});
