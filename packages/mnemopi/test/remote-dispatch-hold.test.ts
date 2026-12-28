import { afterEach, describe, expect, it } from "bun:test";
import type { DispatchHold, FetchImpl } from "@oh-my-pi/pi-ai";
import { addModelCallGuard, ModelCallRefusedError } from "@oh-my-pi/pi-ai/model-call-guard";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { embed } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { configuredModel } from "@oh-my-pi/pi-mnemopi/core/guard-model";
import { complete } from "@oh-my-pi/pi-mnemopi/core/local-llm";
import { Mnemopi, type MnemopiOptions } from "@oh-my-pi/pi-mnemopi/core/memory";
import { fetchBehindHold } from "@oh-my-pi/pi-mnemopi/core/remote-dispatch";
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
	// its URL with no refusal yet, then waits in the held send, and a guard starts refusing during that wait. When
	// the hold opens the retry is not sent. "holds every attempt the completion retries" above, where the hold opens
	// with no refusal and the retry goes out, is the control.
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

// `fetch` sends a `post` as a POST: a send behind the hold whose method is spelled in lower case reads the guards in
// its send step like an upper-case one.
describe("fetchBehindHold with a lowercase post", () => {
	for (const held of [false, true]) {
		it(held ? "a send a guard holds is not made" : "control: the send goes out when no guard holds it", async () => {
			const model = configuredModel("openai/lowercase-post", "https://mnemopi.example.test/v1");
			const g = gate();
			const sent: string[] = [];
			const removeGuard = addModelCallGuard({
				refuse: candidate => (held && candidate.id === model.id ? "held by the test guard" : undefined),
			});
			try {
				const pending = fetchBehindHold(
					async (input, init) => {
						sent.push(
							(input instanceof Request ? new Request(input, init) : new Request(String(input), init)).method,
						);
						return completionReply("remote summary");
					},
					g.hold,
					model,
				)("https://mnemopi.example.test/v1/chat/completions", { method: "post" });
				if (held) await expect(pending).rejects.toBeInstanceOf(ModelCallRefusedError);
				else expect((await pending).ok).toBe(true);
				expect(sent).toEqual(held ? [] : ["POST"]);
			} finally {
				removeGuard();
			}
		});
	}
});

// The method the guards judge is the method that goes out: a caller that rewrites its init while the request waits on
// the hold sends the rewritten method, and the guards read that one, in the step that sends it.
describe("fetchBehindHold reads the method after the hold", () => {
	for (const held of [false, true]) {
		it(
			held
				? "a GET rewritten to a post while it waits is held by a guard that closed meanwhile"
				: "control: a GET rewritten to a post while it waits goes out as a POST when no guard holds it",
			async () => {
				const model = configuredModel("openai/method-after-hold", "https://mnemopi.example.test/v1");
				const g = gate();
				const sent: string[] = [];
				let refuse = false;
				const removeGuard = addModelCallGuard({
					refuse: candidate => (refuse && candidate.id === model.id ? "held by the test guard" : undefined),
				});
				try {
					g.close();
					const init: RequestInit = { method: "GET" };
					const pending = fetchBehindHold(
						async (input, requestInit) => {
							sent.push(
								(input instanceof Request
									? new Request(input, requestInit)
									: new Request(String(input), requestInit)
								).method,
							);
							return completionReply("remote summary");
						},
						g.hold,
						model,
					)("https://mnemopi.example.test/v1/chat/completions", init).then(
						() => "sent",
						error => (error instanceof ModelCallRefusedError ? "held" : String(error)),
					);
					await g.parked;
					expect(sent).toEqual([]);
					init.method = "post";
					refuse = held;
					g.open();
					expect({ result: await pending, sent }).toEqual(
						held ? { result: "held", sent: [] } : { result: "sent", sent: ["POST"] },
					);
				} finally {
					g.open();
					removeGuard();
				}
			},
		);
	}
});
