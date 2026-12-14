import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ApiKeyResolver, DispatchHold } from "@oh-my-pi/pi-ai";
import { addModelCallGuard, ModelCallRefusedError } from "@oh-my-pi/pi-ai/model-call-guard";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { embed, resetEmbeddingProviderForTests } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { callRemoteLlm } from "@oh-my-pi/pi-mnemopi/core/local-llm";
import { withMnemopiRuntimeOptions } from "@oh-my-pi/pi-mnemopi/core/runtime-options";
import * as piUtils from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { clearConfigValueCache } from "../src/config/resolve-config-value";
import { AuthStorage } from "../src/session/auth-storage";
import { searchGemini } from "../src/web/search/providers/gemini";
import {
	type FakeClocks,
	type GatedKeySource,
	gatedKeySource,
	sentCredential,
	useFakeClocks,
} from "./helpers/command-key";

const HOLD_REASON = "held: cyber_policy";

function geminiAnswer(): Response {
	return new Response(
		`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] })}\n\n`,
		{ headers: { "content-type": "text/event-stream" } },
	);
}

/**
 * A dispatch hold the test closes and opens. `parked` settles once a request
 * asks it while it is closed; it is renewed when the hold opens.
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

describe("command keys at S's guarded and held final steps of search and mnemopi", () => {
	let dir: string;
	let clocks: FakeClocks;
	let storage: AuthStorage;
	let registry: ModelRegistry;
	let source: GatedKeySource;

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-key-held-final-steps-"));
		clocks = useFakeClocks();
		storage = await AuthStorage.create(":memory:");
		source = gatedKeySource(dir);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		clearConfigValueCache();
		storage.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	async function configure(provider: string, limited: boolean, extra: Record<string, unknown> = {}): Promise<void> {
		const modelsPath = path.join(dir, "models.json");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					[provider]: {
						api: "openai-completions",
						baseUrl: "https://provider.example/v1",
						apiKey: `!${source.command}`,
						...(limited ? { apiKeyMaxAgeSeconds: 2 } : {}),
						models: [{ id: "fixture-model", name: "Fixture", input: ["text"] }],
						...extra,
					},
				},
			}),
		);
		registry = new ModelRegistry(storage, modelsPath);
	}

	/** The key command's next run prints a new key, and its output is now past the 2 s limit. */
	function expire(): void {
		source.emit(source.token(2));
		clocks.monotonicMs += 3_000;
		clocks.wallMs += 3_000;
	}

	for (const limited of [true, false]) {
		const label = limited ? "C9 (S guard)" : "control (no setting)";

		test(`${label} Gemini search: a guard refusal recorded after the attempt's own guard read ${limited ? "holds a later send whose key read was in flight" : "leaves the unlisted later send to go out, as S does"}`, async () => {
			await configure("gemini-search", limited, {
				api: "google-generative-ai",
				baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			});
			const model = registry.find("gemini-search", "fixture-model");
			if (!model) throw new Error("Expected Gemini search model");
			let held = false;
			const removeGuard = addModelCallGuard({
				refuse: candidate => (held && candidate.id === model.id ? HOLD_REASON : undefined),
			});
			// One attempt of `fetchWithRetry` sends its request twice through the final step: the second
			// send is later than the attempt's guard read, which `guardedRequestUrl` makes once per attempt.
			let armed = true;
			const original = piUtils.fetchWithRetry;
			vi.spyOn(piUtils, "fetchWithRetry").mockImplementation((url, options = {}) => {
				const below = options.fetch ?? fetch;
				const twice: FetchImpl = async (input, init) => {
					if (!armed) return below(input, init);
					armed = false;
					await (await below(input, init)).arrayBuffer();
					expire();
					source.closeGate();
					if (!limited) held = true;
					const second = below(input, init);
					if (limited) {
						// The second send's key read is running the key command, which waits at the gate.
						expect(await source.untilRuns(2, second)).toBe(true);
						held = true;
					}
					source.openGate();
					return second;
				};
				return original(url, { ...options, fetch: twice });
			});
			const keys: string[] = [];
			try {
				const search = searchGemini({
					query: "final step",
					authStorage: storage,
					model,
					modelRegistry: registry,
					fetch: async (input, init) => {
						keys.push(sentCredential(input, init));
						return geminiAnswer();
					},
				});
				if (limited) {
					const error = await search.then(
						() => undefined,
						rejection => rejection,
					);
					expect(error).toBeInstanceOf(ModelCallRefusedError);
					expect((error as Error).message).toBe(HOLD_REASON);
					expect(keys).toEqual([source.token(1)]);
					expect(source.runs()).toBe(2);
				} else {
					await search;
					expect(keys).toEqual([source.token(1), source.token(1)]);
					expect(source.runs()).toBe(1);
				}
			} finally {
				removeGuard();
			}
		});
	}

	const heldRows: Array<{
		name: string;
		run: (hold: DispatchHold, apiKey: ApiKeyResolver, fetch: FetchImpl) => Promise<unknown>;
		answer: () => Response;
	}> = [
		{
			name: "remote LLM",
			run: (hold, apiKey, fetch) =>
				withMnemopiRuntimeOptions(
					{ llm: { baseUrl: "https://llm.example/v1", apiKey, model: "fixture-model" }, beforeDispatch: hold },
					() => callRemoteLlm("final step", 0.2, { fetch }),
				),
			answer: () => Response.json({ choices: [{ message: { content: "Remote summary." } }] }),
		},
		{
			name: "embeddings",
			run: (hold, apiKey, fetch) => {
				const originalFetch = globalThis.fetch;
				vi.spyOn(globalThis, "fetch").mockImplementation(
					Object.assign(fetch, { preconnect: originalFetch.preconnect }),
				);
				resetEmbeddingProviderForTests();
				return withMnemopiRuntimeOptions(
					{
						embeddings: { model: "text-embedding-v4", apiUrl: "https://embed.example/v1", apiKey },
						beforeDispatch: hold,
					},
					() => embed(["held final step"]),
				);
			},
			answer: () => Response.json({ data: [{ index: 0, embedding: [1, 0, 0] }] }),
		},
	];

	for (const limited of [true, false]) {
		const label = limited ? "S held later send" : "control (no setting)";
		for (const row of heldRows) {
			test(`${label} mnemopi ${row.name}: a retry held at the instance's hold ${limited ? "carries the key read after the hold" : "carries the as-built key, as S sends it"}`, async () => {
				await configure(row.name === "embeddings" ? "embeddings" : "remote-llm", limited);
				const model = registry.find(row.name === "embeddings" ? "embeddings" : "remote-llm", "fixture-model");
				if (!model) throw new Error("Expected mnemopi model");
				const g = gate();
				const sent: Array<{ key: string; closed: boolean }> = [];
				const pending = row.run(g.hold, registry.resolver(model), async (input, init) => {
					sent.push({ key: sentCredential(input, init), closed: g.closed });
					if (sent.length > 1) return row.answer();
					// The hold closes while the first attempt is on the wire, so the retry parks at it.
					g.close();
					return new Response("busy", { status: 503, headers: { "retry-after": "0" } });
				});
				await g.parked;
				// The key ages past its limit and changes while the retry waits.
				expire();
				g.open();
				expect(await pending).toBeTruthy();
				expect(sent).toEqual([
					{ key: source.token(1), closed: false },
					{ key: limited ? source.token(2) : source.token(1), closed: false },
				]);
				expect(source.runs()).toBe(limited ? 2 : 1);
			});
		}
	}
});
