/** `MnemopiOptions.beforeDispatch`: a host's hold on every remote request an instance makes. */
import { afterEach, describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { embed } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { callConfiguredCompletion, callRemoteLlm } from "@oh-my-pi/pi-mnemopi/core/local-llm";
import { Mnemopi, type MnemopiOptions } from "@oh-my-pi/pi-mnemopi/core/memory";
import {
	type EmbeddingRequestFailure,
	type MnemopiLlmCompleteOptions,
	withMnemopiRuntimeOptions,
} from "@oh-my-pi/pi-mnemopi/core/runtime-options";
import { TempDir } from "@oh-my-pi/pi-utils";

registerMockApi();

const cleanups: Array<() => void> = [];

afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** A hold the test opens and closes. */
interface Gate {
	hold(): void | Promise<void>;
	readonly closed: boolean;
	/** Settles once a request asks the closed hold; renewed when it opens. */
	readonly parked: Promise<void>;
	close(): void;
	open(): void;
}

function gate(): Gate {
	let closed: PromiseWithResolvers<void> | undefined;
	let parked = Promise.withResolvers<void>();
	return {
		hold: (): void | Promise<void> => {
			if (!closed) return;
			parked.resolve();
			return closed.promise;
		},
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

function memoryWith(options: MnemopiOptions): Mnemopi {
	const dir = TempDir.createSync("@mnemopi-dispatch-hold-");
	const memory = new Mnemopi({ dbPath: dir.join("mnemopi.db"), reconcile: false, ...options });
	cleanups.push(
		() => dir.removeSync(),
		() => memory.close(),
	);
	return memory;
}

const inScope = <T>(memory: Mnemopi, fn: () => T): T => withMnemopiRuntimeOptions(memory.runtimeOptions, fn);
const completionReply = (text: string) => Response.json({ choices: [{ message: { content: text } }] });
const REMOTE_LLM = { baseUrl: "http://remote.test/v1", apiKey: "sk-test", model: "m" };

/** An embedding endpoint that records, for each request, whether `g` was closed as it arrived. */
function embeddingEndpoint(g: Gate) {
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
	cleanups.push(() => server.stop(true));
	return { sent, options: { model: "openai/text-embedding-3-small", apiUrl: server.url.href, apiKey: "sk-test" } };
}

describe("remote requests behind the instance's beforeDispatch", () => {
	it("holds a remote completion until the hold opens", async () => {
		const g = gate();
		const sent: boolean[] = [];
		const fetch: FetchImpl = async () => {
			sent.push(g.closed);
			return completionReply("remote summary");
		};
		const memory = memoryWith({ llm: REMOTE_LLM, beforeDispatch: g.hold });
		g.close();
		const pending = inScope(memory, () => callRemoteLlm("summarize", 0.3, { fetch }));
		await Promise.race([g.parked, pending]);
		expect(sent).toEqual([]);

		g.open();
		expect(await pending).toBe("remote summary");
		expect(sent).toEqual([false]);
	});

	it("holds every attempt the completion retries, not only the first", async () => {
		const g = gate();
		const sent: boolean[] = [];
		const fetch: FetchImpl = async () => {
			sent.push(g.closed);
			if (sent.length > 1) return completionReply("second attempt");
			// The hold closes while the first attempt is on the wire.
			g.close();
			return new Response("busy", { status: 503, headers: { "retry-after": "0" } });
		};
		const memory = memoryWith({ llm: REMOTE_LLM, beforeDispatch: g.hold });
		const pending = inScope(memory, () => callRemoteLlm("summarize", 0.3, { fetch }));
		await Promise.race([g.parked, pending]);
		expect(sent).toEqual([false]);

		g.open();
		expect(await pending).toBe("second attempt");
		expect(sent).toEqual([false, false]);
	});

	it("fails a held completion without sending it when the hold rejects", async () => {
		const sent: unknown[] = [];
		const memory = memoryWith({ llm: REMOTE_LLM, beforeDispatch: () => Promise.reject(new Error("memory closed")) });
		const fetch: FetchImpl = async () => {
			sent.push(true);
			return completionReply("should not be sent");
		};
		expect(await inScope(memory, () => callRemoteLlm("summarize", 0.3, { fetch }))).toBeNull();
		expect(sent).toEqual([]);
	});

	it("holds a remote embedding until the hold opens", async () => {
		const g = gate();
		const { sent, options } = embeddingEndpoint(g);
		const memory = memoryWith({ embeddings: options, beforeDispatch: g.hold });
		g.close();
		const pending = inScope(memory, () => embed(["paused memory"]));
		await Promise.race([g.parked, pending]);
		expect(sent).toEqual([]);

		g.open();
		expect((await pending)?.map(row => row && Array.from(row))).toEqual([[1, 2, 3]]);
		expect(sent).toEqual([false]);
	});

	it("reports no failed embedding request for one its hold refused", async () => {
		const g = gate();
		const { sent, options } = embeddingEndpoint(g);
		const failures: EmbeddingRequestFailure[] = [];
		const memory = memoryWith({
			embeddings: { ...options, onRequestFailed: failure => failures.push(failure) },
			beforeDispatch: () => Promise.reject(new Error("memory closed")),
		});
		expect(await inScope(memory, () => embed(["paused memory"]))).toBeNull();
		expect({ sent, failures }).toEqual({ sent: [], failures: [] });
	});

	it("hands the hold to a custom completion, which sends the request itself", async () => {
		const g = gate();
		let received: MnemopiLlmCompleteOptions | undefined;
		const memory = memoryWith({
			llm: async (_prompt, opts) => {
				received = opts;
				return "custom";
			},
			beforeDispatch: g.hold,
		});
		expect(await inScope(memory, () => callConfiguredCompletion("summarize", 0))).toBe("custom");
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
		const pending = inScope(memory, () => callConfiguredCompletion("summarize", 0));
		await Promise.race([g.parked, pending]);
		expect(sent).toEqual([]);

		g.open();
		expect(await pending).toBe("model summary");
		expect(sent).toEqual([false]);
	});
});
