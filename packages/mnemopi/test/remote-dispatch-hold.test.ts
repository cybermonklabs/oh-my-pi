import { afterEach, describe, expect, it } from "bun:test";
import type { ApiKeyResolver, DispatchHold, FetchImpl } from "@oh-my-pi/pi-ai";
import { addModelCallGuard } from "@oh-my-pi/pi-ai/model-call-guard";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { embed } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { complete } from "@oh-my-pi/pi-mnemopi/core/local-llm";
import { Mnemopi, type MnemopiOptions } from "@oh-my-pi/pi-mnemopi/core/memory";
import { type MnemopiLlmCompleteOptions, withMnemopiRuntimeOptions } from "@oh-my-pi/pi-mnemopi/core/runtime-options";
import { TempDir } from "@oh-my-pi/pi-utils";

registerMockApi();

const tempDirs: TempDir[] = [];
const memories: Mnemopi[] = [];
const servers: Bun.Server<undefined>[] = [];

afterEach(() => {
	for (const memory of memories.splice(0)) memory.close();
	for (const server of servers.splice(0)) server.stop(true);
	for (const tempDir of tempDirs.splice(0)) tempDir.removeSync();
});

/**
 * A hold the test opens and closes, standing in for a host's `/pause`.
 * `parked` settles once a request asks the hold while it is closed: the
 * request has reached its last step before the wire and waits there. It is
 * renewed when the hold opens, so a test may await it before it closes.
 */
function gate() {
	let closed: PromiseWithResolvers<void> | undefined;
	let parked = Promise.withResolvers<void>();
	const hold: DispatchHold = () => {
		if (!closed) return;
		parked.resolve();
		return closed.promise;
	};
	return {
		hold,
		get closed() {
			return closed !== undefined;
		},
		get parked() {
			return parked.promise;
		},
		close() {
			closed ??= Promise.withResolvers<void>();
		},
		open() {
			closed?.resolve();
			closed = undefined;
			parked = Promise.withResolvers<void>();
		},
	};
}

/** One macrotask turn: whatever a request that slipped past the hold would do next has run. */
function tick(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

function memoryWith(options: MnemopiOptions): Mnemopi {
	const tempDir = TempDir.createSync("@mnemopi-dispatch-hold-");
	tempDirs.push(tempDir);
	const memory = new Mnemopi({ dbPath: tempDir.join("mnemopi.db"), reconcile: false, ...options });
	memories.push(memory);
	return memory;
}

function completionReply(text: string): Response {
	return Response.json({ choices: [{ message: { content: text } }] });
}

describe("remote requests behind the instance's beforeDispatch", () => {
	it("holds a remote completion until the hold opens", async () => {
		const g = gate();
		const sent: boolean[] = [];
		const fetchMock: FetchImpl = async () => {
			sent.push(g.closed);
			return completionReply("remote summary");
		};
		const memory = memoryWith({
			llm: { baseUrl: "http://remote.test/v1", apiKey: "sk-test", model: "m" },
			beforeDispatch: g.hold,
		});

		g.close();
		const pending = withMnemopiRuntimeOptions(memory.runtimeOptions, () =>
			complete("summarize", 0.3, { fetch: fetchMock }),
		);
		await g.parked;
		await tick();
		expect(sent).toEqual([]);

		g.open();
		expect(await pending).toBe("remote summary");
		expect(sent).toEqual([false]);
	});

	it("holds every attempt the completion retries, not only the first", async () => {
		const g = gate();
		const sent: boolean[] = [];
		const fetchMock: FetchImpl = async () => {
			sent.push(g.closed);
			if (sent.length > 1) return completionReply("second attempt");
			// The hold closes while the first attempt is on the wire.
			g.close();
			return new Response("busy", { status: 503, headers: { "retry-after": "0" } });
		};
		const memory = memoryWith({
			llm: { baseUrl: "http://remote.test/v1", apiKey: "sk-test", model: "m" },
			beforeDispatch: g.hold,
		});

		const pending = withMnemopiRuntimeOptions(memory.runtimeOptions, () =>
			complete("summarize", 0.3, { fetch: fetchMock }),
		);
		// The retry has reached the hold the first attempt's response found closed.
		await g.parked;
		await tick();
		expect(sent).toEqual([false]);

		g.open();
		expect(await pending).toBe("second attempt");
		expect(sent).toEqual([false, false]);
	});

	it("fails a held completion without sending it when the hold rejects", async () => {
		const sent: unknown[] = [];
		const fetchMock: FetchImpl = async () => {
			sent.push(true);
			return completionReply("should not be sent");
		};
		const owner = new AbortController();
		const ownerGone = Promise.withResolvers<void>();
		owner.signal.addEventListener("abort", () => ownerGone.reject(owner.signal.reason), { once: true });
		const memory = memoryWith({
			llm: { baseUrl: "http://remote.test/v1", apiKey: "sk-test", model: "m" },
			beforeDispatch: () => ownerGone.promise,
		});

		const pending = withMnemopiRuntimeOptions(memory.runtimeOptions, () =>
			complete("summarize", 0.3, { fetch: fetchMock }),
		);
		await tick();
		owner.abort(new Error("memory closed"));
		expect(await pending).toBeNull();
		expect(sent).toEqual([]);
	});

	it("holds a remote embedding until the hold opens", async () => {
		const g = gate();
		const sent: boolean[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				sent.push(g.closed);
				const { input } = (await request.json()) as { input: string[] };
				return Response.json({ data: input.map(() => ({ embedding: [1, 2, 3] })) });
			},
		});
		servers.push(server);
		const memory = memoryWith({
			embeddings: { model: "openai/text-embedding-3-small", apiUrl: server.url.href, apiKey: "sk-test" },
			beforeDispatch: g.hold,
		});

		g.close();
		const pending = withMnemopiRuntimeOptions(memory.runtimeOptions, () => embed(["paused memory"]));
		await g.parked;
		await tick();
		expect(sent).toEqual([]);

		g.open();
		const rows = await pending;
		expect(rows?.map(row => Array.from(row))).toEqual([[1, 2, 3]]);
		expect(sent).toEqual([false]);
	});

	it("ends a recall's held query embedding on the recall's own signal, without sending it", async () => {
		const g = gate();
		const sent: boolean[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				sent.push(g.closed);
				const { input } = (await request.json()) as { input: string[] };
				return Response.json({ data: input.map(() => ({ embedding: [1, 2, 3] })) });
			},
		});
		servers.push(server);
		const memory = memoryWith({
			embeddings: { model: "openai/text-embedding-3-small", apiUrl: server.url.href, apiKey: "sk-test" },
			beforeDispatch: g.hold,
		});
		memory.remember("The deploy host is alpha-7.", { source: "test", extract: false });
		// The row's own embedding goes out while the hold is open.
		await memory.flushExtractions();
		sent.length = 0;
		const turn = new AbortController();

		g.close();
		const recalled = memory.recallEnhanced("deploy host", 5, { signal: turn.signal });
		await g.parked;
		turn.abort(new Error("turn cancelled"));
		// Without its embedding the recall still ranks by text.
		expect((await recalled).map(result => result.content)).toContain("The deploy host is alpha-7.");

		g.open();
		await tick();
		expect(sent).toEqual([]);
	});

	it("hands the hold to a custom completion that sends the request itself", async () => {
		const g = gate();
		let received: MnemopiLlmCompleteOptions | undefined;
		const memory = memoryWith({
			llm: async (_prompt, opts) => {
				received = opts;
				return "custom";
			},
			beforeDispatch: g.hold,
		});

		expect(await withMnemopiRuntimeOptions(memory.runtimeOptions, () => complete("summarize"))).toBe("custom");
		expect(received?.beforeDispatch).toBe(g.hold);
	});

	it("passes the hold to a pi-ai model completion", async () => {
		const g = gate();
		const sent: boolean[] = [];
		const model = createMockModel({
			handler: () => {
				sent.push(g.closed);
				return { content: ["model summary"] };
			},
		});
		const memory = memoryWith({ llm: model, beforeDispatch: g.hold });

		g.close();
		const pending = withMnemopiRuntimeOptions(memory.runtimeOptions, () => complete("summarize"));
		await g.parked;
		await tick();
		expect(sent).toEqual([]);

		g.open();
		expect(await pending).toBe("model summary");
		expect(sent).toEqual([false]);
	});

	// Each attempt's URL reads the model-call guards before the attempt, and the held send reads them again in its
	// own step, after the hold's wait. Here the first attempt closes the hold and is answered 503; the retry reads
	// its URL with no refusal yet, then waits in the held send, and the refusal another call meets lands during that
	// wait (an OpenAI `cyber_policy` refusal, which holds the OpenAI and unknown families). When the hold opens the
	// retry is not sent. "holds every attempt the completion retries" above, where the hold opens with no refusal
	// and the retry goes out, is the control.
	it.each([
		["a remote completion's", "completion"],
		["a remote embedding's", "embedding"],
	] as const)("holds %s retry when a refusal is recorded while it waits on the hold", async (_name, path) => {
		const g = gate();
		let refused = false;
		const removeGuard = addModelCallGuard({
			refuse: model =>
				refused && (model.identity.class === "openai" || model.identity.class === "unknown")
					? "held: cyber_policy"
					: undefined,
		});
		const sent: boolean[] = [];
		/** The first attempt closes the hold and asks for an immediate retry. */
		const firstAttempt = (): Response | undefined => {
			if (sent.length > 1) return undefined;
			g.close();
			return new Response("busy", { status: 503, headers: { "Retry-After": "0" } });
		};
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				sent.push(g.closed);
				const { input } = (await request.json()) as { input: string[] };
				return firstAttempt() ?? Response.json({ data: input.map(() => ({ embedding: [1, 2, 3] })) });
			},
		});
		servers.push(server);
		const memory = memoryWith(
			path === "completion"
				? {
						llm: { baseUrl: "http://remote.test/v1", apiKey: "sk-test", model: "openai/gpt-4o-mini" },
						beforeDispatch: g.hold,
					}
				: {
						embeddings: { model: "openai/text-embedding-3-small", apiUrl: server.url.href, apiKey: "sk-test" },
						beforeDispatch: g.hold,
					},
		);
		const fetchMock: FetchImpl = async () => {
			sent.push(g.closed);
			return firstAttempt() ?? completionReply("remote summary");
		};
		try {
			const pending = withMnemopiRuntimeOptions(memory.runtimeOptions, () =>
				path === "completion"
					? complete("summarize", 0.3, { fetch: fetchMock })
					: embed(["held while its retry waits"]),
			);
			await g.parked;
			// Another call of the session tree meets OpenAI's refusal while the retry waits.
			refused = true;
			g.open();
			const result = await pending;
			expect(sent).toEqual([false]);
			expect(result).toBeNull();
		} finally {
			removeGuard();
		}
	});
});

/** One answer of a {@link scriptedHold}: let the ask through, or refuse it with `refuse`, whatever value that is. */
type HoldAnswer = "admit" | { refuse: unknown };

/**
 * A hold that answers its asks in order from `answers`, then admits every later ask: a host's admission that refuses
 * one send and would let a later one through, so an automatic second attempt after the refusal shows up as a send.
 */
function scriptedHold(answers: readonly HoldAnswer[]): { hold: DispatchHold; asked: () => number } {
	let asked = 0;
	const hold: DispatchHold = () => {
		const answer = answers[asked++];
		if (answer !== undefined && answer !== "admit") return Promise.reject(answer.refuse);
	};
	return { hold, asked: () => asked };
}

/** A resolver for two keys: the first, then the second once an auth failure asks for another. */
function rotatingKey(): { apiKey: ApiKeyResolver; resolved: string[] } {
	const resolved: string[] = [];
	const apiKey: ApiKeyResolver = ctx => {
		const key = ctx.error === undefined ? "sk-first" : "sk-second";
		resolved.push(key);
		return key;
	};
	return { apiKey, resolved };
}

/** The bearer a request carried, or "" without one. */
function bearerOf(init: RequestInit | undefined): string {
	return new Headers(init?.headers).get("authorization") ?? "";
}

/** An embedding endpoint that answers every request and records the bearer each one carried. */
function embeddingServer(reply: (bearer: string) => Response | undefined = () => undefined): {
	url: string;
	sent: string[];
} {
	const sent: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const bearer = request.headers.get("authorization") ?? "";
			sent.push(bearer);
			const { input } = (await request.json()) as { input: string[] };
			return reply(bearer) ?? Response.json({ data: input.map(() => ({ embedding: [1, 2, 3] })) });
		},
	});
	servers.push(server);
	return { url: server.url.href, sent };
}

/**
 * Values a hold refuses a send with, each reading like a failure a retry loop sends the request again for: fetchWithRetry
 * takes any rejection of a fetch for a network failure, `undefined` included.
 */
const TRANSIENT_REFUSALS = [
	["an Error", new Error("HTTP 503 Service Unavailable")],
	["a string", "HTTP 503 Service Unavailable"],
	["undefined", undefined],
] as const;

/** Reads like a 401, which withAuth answers with another key. */
const AUTH_REFUSAL = "HTTP 401 Unauthorized: invalid api key";

// A hold's refusal ends its request: no retry loop (fetchWithRetry's, the completion retry's) and no key rotation
// (withAuth's) sends the refused request again, whatever value the hold refused with, and the API keeps its null result.
// A later call is a new request, which the same hold may admit.
describe("a refusal of the instance's beforeDispatch ends the request", () => {
	// Failure mode: the configured completion's retry, told nothing of the refusal, takes it for a transient failure and
	// sends the completion again. A string carries no mark, so only the request's record can tell it is a refusal. (An
	// Error is marked, and `undefined` reads as no failure the retry repeats: the retry already ends both.)
	it("sends a pi-ai model completion refused once with a string no more", async () => {
		const refusal = "HTTP 503 Service Unavailable";
		const { hold, asked } = scriptedHold([{ refuse: refusal }]);
		const model = createMockModel({ handler: { content: ["model summary"] } });
		const memory = memoryWith({ llm: model, beforeDispatch: hold });

		const refused = await withMnemopiRuntimeOptions(memory.runtimeOptions, () => complete("summarize"));
		expect({ refused, sent: model.calls.length, asked: asked() }).toEqual({ refused: null, sent: 0, asked: 1 });

		expect(await withMnemopiRuntimeOptions(memory.runtimeOptions, () => complete("summarize"))).toBe("model summary");
		expect(model.calls.length).toBe(1);
	});

	it("retries a pi-ai model completion's transient failure (control)", async () => {
		const model = createMockModel({
			responses: [{ stopReason: "error", errorMessage: "503 Service Unavailable" }],
			handler: { content: ["model summary"] },
		});
		const memory = memoryWith({ llm: model, beforeDispatch: () => {} });

		expect(await withMnemopiRuntimeOptions(memory.runtimeOptions, () => complete("summarize"))).toBe("model summary");
		expect(model.calls.length).toBe(2);
	});

	// Failure mode: the refusal of a remote completion's send rejects its fetch, and fetchWithRetry takes it for a network
	// error and sends the completion again.
	it.each(TRANSIENT_REFUSALS)(
		"sends a remote completion refused once at its send with %s no more",
		async (_name, refusal) => {
			const { hold, asked } = scriptedHold(["admit", { refuse: refusal }]);
			const sent: string[] = [];
			const fetchMock: FetchImpl = async (_input, init) => {
				sent.push(bearerOf(init));
				return completionReply("remote summary");
			};
			const memory = memoryWith({
				llm: { baseUrl: "http://remote.test/v1", apiKey: "sk-test", model: "m" },
				beforeDispatch: hold,
			});
			const run = () =>
				withMnemopiRuntimeOptions(memory.runtimeOptions, () => complete("summarize", 0.3, { fetch: fetchMock }));

			const refused = await run();
			expect({ refused, sent, asked: asked() }).toEqual({ refused: null, sent: [], asked: 2 });

			expect(await run()).toBe("remote summary");
			expect(sent).toEqual(["Bearer sk-test"]);
		},
	);

	// Failure mode: the hold's refusal of the wait before a remote completion's deadline reads like a 401, and withAuth,
	// told nothing of the refusal, sends the completion again with another key.
	it("sends a remote completion refused at its preflight hold with a string reading as a 401 with no other key", async () => {
		const { hold, asked } = scriptedHold([{ refuse: AUTH_REFUSAL }]);
		const { apiKey, resolved } = rotatingKey();
		const sent: string[] = [];
		const fetchMock: FetchImpl = async (_input, init) => {
			sent.push(bearerOf(init));
			return completionReply("remote summary");
		};
		const memory = memoryWith({
			llm: { baseUrl: "http://remote.test/v1", apiKey, model: "m" },
			beforeDispatch: hold,
		});
		const run = () =>
			withMnemopiRuntimeOptions(memory.runtimeOptions, () => complete("summarize", 0.3, { fetch: fetchMock }));

		const refused = await run();
		expect({ refused, sent, asked: asked(), resolved }).toEqual({
			refused: null,
			sent: [],
			asked: 1,
			resolved: ["sk-first"],
		});

		expect(await run()).toBe("remote summary");
		expect(sent).toEqual(["Bearer sk-first"]);
	});

	it("sends a remote completion again with another key after a real 401 (control)", async () => {
		const { apiKey } = rotatingKey();
		const sent: string[] = [];
		const fetchMock: FetchImpl = async (_input, init) => {
			const bearer = bearerOf(init);
			sent.push(bearer);
			return bearer === "Bearer sk-first"
				? new Response("unauthorized", { status: 401 })
				: completionReply("remote summary");
		};
		const memory = memoryWith({
			llm: { baseUrl: "http://remote.test/v1", apiKey, model: "m" },
			beforeDispatch: () => {},
		});

		expect(
			await withMnemopiRuntimeOptions(memory.runtimeOptions, () => complete("summarize", 0.3, { fetch: fetchMock })),
		).toBe("remote summary");
		expect(sent).toEqual(["Bearer sk-first", "Bearer sk-second"]);
	});

	// Failure mode: as for the completion, fetchWithRetry sends a remote embedding the hold refused again.
	it.each(TRANSIENT_REFUSALS)(
		"sends a remote embedding refused once at its send with %s no more",
		async (_name, refusal) => {
			const { hold, asked } = scriptedHold(["admit", { refuse: refusal }]);
			const server = embeddingServer();
			const memory = memoryWith({
				embeddings: { model: "openai/text-embedding-3-small", apiUrl: server.url, apiKey: "sk-test" },
				beforeDispatch: hold,
			});

			const refused = await withMnemopiRuntimeOptions(memory.runtimeOptions, () => embed(["refused memory"]));
			expect({ refused, sent: server.sent, asked: asked() }).toEqual({ refused: null, sent: [], asked: 2 });

			const rows = await withMnemopiRuntimeOptions(memory.runtimeOptions, () => embed(["later memory"]));
			expect(rows?.map(row => Array.from(row))).toEqual([[1, 2, 3]]);
			expect(server.sent).toEqual(["Bearer sk-test"]);
		},
	);

	// Failure mode: as for the completion, withAuth sends a remote embedding whose preflight hold refused it again with
	// another key.
	it("sends a remote embedding refused at its preflight hold with a string reading as a 401 with no other key", async () => {
		const { hold, asked } = scriptedHold([{ refuse: AUTH_REFUSAL }]);
		const { apiKey, resolved } = rotatingKey();
		const server = embeddingServer();
		const memory = memoryWith({
			embeddings: { model: "openai/text-embedding-3-small", apiUrl: server.url, apiKey },
			beforeDispatch: hold,
		});

		const refused = await withMnemopiRuntimeOptions(memory.runtimeOptions, () => embed(["refused memory"]));
		expect({ refused, sent: server.sent, asked: asked(), resolved }).toEqual({
			refused: null,
			sent: [],
			asked: 1,
			resolved: ["sk-first"],
		});

		const rows = await withMnemopiRuntimeOptions(memory.runtimeOptions, () => embed(["later memory"]));
		expect(rows?.map(row => Array.from(row))).toEqual([[1, 2, 3]]);
		expect(server.sent).toEqual(["Bearer sk-first"]);
	});

	it("sends a remote embedding again with another key after a real 401 (control)", async () => {
		const { apiKey } = rotatingKey();
		const server = embeddingServer(bearer =>
			bearer === "Bearer sk-first" ? new Response("unauthorized", { status: 401 }) : undefined,
		);
		const memory = memoryWith({
			embeddings: { model: "openai/text-embedding-3-small", apiUrl: server.url, apiKey },
			beforeDispatch: () => {},
		});

		const rows = await withMnemopiRuntimeOptions(memory.runtimeOptions, () => embed(["rotated memory"]));
		expect(rows?.map(row => Array.from(row))).toEqual([[1, 2, 3]]);
		expect(server.sent).toEqual(["Bearer sk-first", "Bearer sk-second"]);
	});

	// Failure mode: a hold that rejects once its request was cancelled is taken for a refusal, or its value for an auth
	// failure that another key may fix. The cancellation stays the request's end: no key rotation, no send.
	it("keeps an embedding cancelled while held a cancellation when its hold rejects afterwards", async () => {
		const parked = Promise.withResolvers<void>();
		const late = Promise.withResolvers<void>();
		const { apiKey, resolved } = rotatingKey();
		const server = embeddingServer();
		const memory = memoryWith({
			embeddings: { model: "openai/text-embedding-3-small", apiUrl: server.url, apiKey },
			beforeDispatch: () => {
				parked.resolve();
				return late.promise;
			},
		});
		const turn = new AbortController();

		const pending = withMnemopiRuntimeOptions(memory.runtimeOptions, () => embed(["cancelled memory"], turn.signal));
		await parked.promise;
		turn.abort(new Error("turn cancelled"));
		late.reject(AUTH_REFUSAL);
		expect({ result: await pending, sent: server.sent, resolved }).toEqual({
			result: null,
			sent: [],
			resolved: ["sk-first"],
		});
	});
});
