import { environment, LOCAL_EMBEDDING_ENV, owned } from "./helpers/Umnemopi1";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	embedLocalQuery,
	resetEmbeddingProviderForTests,
	setEmbeddingProviderForTests,
	setLocalModelInitializerForTests,
} from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { Mnemopi } from "@oh-my-pi/pi-mnemopi/core/memory";
import { withMnemopiRuntimeOptions } from "@oh-my-pi/pi-mnemopi/core/runtime-options";

beforeEach(resetEmbeddingProviderForTests);
afterEach(resetEmbeddingProviderForTests);

/** An embedding provider that records each text it is asked to embed in `texts`. */
function recordingProvider(texts: string[]): (input: readonly string[]) => AsyncGenerator<number[][]> {
	return async function* (input) {
		texts.push(...input);
		yield input.map(() => [1, 2, 3]);
	};
}

/** Installs a built-in local model stand-in that records each text it embeds in `texts`. */
function localModel(texts: string[]): void {
	setLocalModelInitializerForTests(async () => ({
		async *embed(input) {
			texts.push(...input);
			yield input.map(() => [0.5, 0.25]);
		},
	}));
}

/** A loopback embedding API that counts its requests. */
function countingEmbeddingApi(): { url: string; requests: () => number; [Symbol.dispose](): void } {
	let requests = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async request => {
			requests++;
			const payload = (await request.json()) as { input: string[] };
			return Response.json({ data: payload.input.map(() => ({ embedding: [1, 2, 3] })) });
		},
	});
	return {
		url: server.url.toString().replace(/\/+$/, ""),
		requests: () => requests,
		[Symbol.dispose]: () => server.stop(true),
	};
}

// A remote compaction's recall embeds its query only where the embedding stays in this process. The decision is made
// at the branch the embedding takes, in the runtime scope the bank embeds in.
describe("a local-only query embedding, at the embedding entry", () => {
	it("(P20) control: the built-in local model embeds the query", async () => {
		using _settings = environment(LOCAL_EMBEDDING_ENV);
		const texts: string[] = [];
		localModel(texts);
		expect(await embedLocalQuery("release owner")).toEqual({ vector: new Float32Array([0.5, 0.25]), remote: false });
		expect(texts.length).toBe(1);
	});

	it("(P20o) a custom provider in the runtime scope is not asked, though the local model would be", async () => {
		using _settings = environment(LOCAL_EMBEDDING_ENV);
		const local: string[] = [];
		const provided: string[] = [];
		localModel(local);
		const result = await withMnemopiRuntimeOptions(
			{ embeddings: { provider: { embed: recordingProvider(provided) } } },
			() => embedLocalQuery("release owner"),
		);
		expect({ result, provided, local }).toEqual({ result: { vector: null, remote: true }, provided: [], local: [] });
	});

	it("(P20o) the process-wide provider override is not asked", async () => {
		using _settings = environment(LOCAL_EMBEDDING_ENV);
		const provided: string[] = [];
		setEmbeddingProviderForTests({ embed: recordingProvider(provided) });
		expect({ result: await embedLocalQuery("release owner"), provided }).toEqual({
			result: { vector: null, remote: true },
			provided: [],
		});
	});

	it("(P20) a hosted embedding model sends no request to the embedding API", async () => {
		using api = countingEmbeddingApi();
		using _settings = environment({
			...LOCAL_EMBEDDING_ENV,
			MNEMOPI_EMBEDDING_MODEL: "openai/text-embedding-3-small",
			MNEMOPI_EMBEDDING_API_URL: api.url,
		});
		expect({ result: await embedLocalQuery("release owner"), requests: api.requests() }).toEqual({
			result: { vector: null, remote: true },
			requests: 0,
		});
	});

	it("(P20) control: with no restriction, the same hosted model's query reaches the embedding API", async () => {
		using api = countingEmbeddingApi();
		using _settings = environment({
			...LOCAL_EMBEDDING_ENV,
			MNEMOPI_EMBEDDING_MODEL: "openai/text-embedding-3-small",
			MNEMOPI_EMBEDDING_API_URL: api.url,
		});
		using memory = owned(new Mnemopi({ dbPath: ":memory:", reconcile: false }));
		expect(await memory.embedQuery("release owner")).toEqual(new Float32Array([1, 2, 3]));
		expect(api.requests()).toBe(1);
	});

	it("(P20) embeddings turned off embed nothing, and are not a remote embedding", async () => {
		using _settings = environment({ ...LOCAL_EMBEDDING_ENV, MNEMOPI_NO_EMBEDDINGS: "1" });
		expect(await embedLocalQuery("release owner")).toEqual({ vector: null, remote: false });
	});

	it("(P20) each bank decides in its own runtime scope", async () => {
		using _settings = environment(LOCAL_EMBEDDING_ENV);
		const local: string[] = [];
		const provided: string[] = [];
		localModel(local);
		using hosted = owned(
			new Mnemopi({ dbPath: ":memory:", reconcile: false, embeddings: { provider: recordingProvider(provided) } }),
		);
		using onDevice = owned(new Mnemopi({ dbPath: ":memory:", reconcile: false }));
		expect(await hosted.embedLocalQuery("release owner")).toEqual({ vector: null, remote: true });
		expect(await onDevice.embedLocalQuery("release owner")).toEqual({
			vector: new Float32Array([0.5, 0.25]),
			remote: false,
		});
		expect({ provided, local: local.length }).toEqual({ provided: [], local: 1 });
	});
});
