import { afterEach, describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { completeSimple, type DispatchHold, type FetchImpl } from "@oh-my-pi/pi-ai";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { recordDispatchRefusal } from "@oh-my-pi/pi-ai/utils/dispatch-hold";
import { transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import {
	CallableLlmBackend,
	resetHostLlmBackendForTests,
	setHostLlmBackend,
} from "@oh-my-pi/pi-mnemopi/core/llm-backends";
import {
	buildHostPrompt,
	callConfiguredCompletion,
	callRemoteLlm,
	chunkMemoriesByBudget,
	cleanOutput,
	complete,
	llmAvailable,
	summarizeMemories,
} from "@oh-my-pi/pi-mnemopi/core/local-llm";
import { Mnemopi } from "@oh-my-pi/pi-mnemopi/core/memory";
import { withMnemopiRuntimeOptions } from "@oh-my-pi/pi-mnemopi/core/runtime-options";
import { TempDir } from "@oh-my-pi/pi-utils";
import { CHUNKED_MEMORIES, summaryPart, summaryReply } from "./chunked-memories";

const OLD_ENV = { ...process.env };

const tempDirs: TempDir[] = [];

// Per-test SQLite path so `new Mnemopi(...)` never touches the shared default
// bank file. Full-workspace parallel runs otherwise contend on that single path
// and throw SQLITE_BUSY at initBeam once busy_timeout is exceeded (#9886).
function tempDbPath(): string {
	const tempDir = TempDir.createSync("@mnemopi-local-llm-");
	tempDirs.push(tempDir);
	return tempDir.join("mnemopi.db");
}

function restoreEnv(): void {
	for (const key in process.env) {
		if (!(key in OLD_ENV)) delete process.env[key];
	}
	for (const key in OLD_ENV) {
		const value = OLD_ENV[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

afterEach(() => {
	restoreEnv();
	resetHostLlmBackendForTests();
	for (const tempDir of tempDirs.splice(0)) {
		tempDir.removeSync();
	}
});

registerMockApi();

/** A host backend whose context fits one of {@link CHUNKED_MEMORIES} per prompt. */
function enableChunkingHostBackend(): void {
	process.env.MNEMOPI_LLM_ENABLED = "true";
	process.env.MNEMOPI_HOST_LLM_ENABLED = "true";
	process.env.MNEMOPI_HOST_LLM_N_CTX = "2048";
}

/** An OpenAI Completions model a host's own completion sends through. */
const HOST_WIRE_MODEL = buildModel({
	id: "host-summary",
	name: "Host Summary",
	api: "openai-completions",
	provider: "test-mnemopi-host-transport",
	baseUrl: "https://host.invalid/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 1024,
} satisfies ModelSpec<"openai-completions">);

/** A streamed OpenAI Completions answer of `text`. */
function completionStream(text: string): Response {
	const chunk = (choice: Record<string, unknown>) =>
		`data: ${JSON.stringify({ id: "host", object: "chat.completion.chunk", created: 0, model: HOST_WIRE_MODEL.id, choices: [choice] })}\n\n`;
	return new Response(
		`${chunk({ index: 0, delta: { role: "assistant", content: text } })}${chunk({ index: 0, delta: {}, finish_reason: "stop" })}data: [DONE]\n\n`,
		{ headers: { "content-type": "text/event-stream" } },
	);
}

/**
 * A host whose own transport already holds every send on `hold`, the hold it also gives the instance, and whose
 * `completion` sends a summary prompt through pi-ai on that transport, with the hold and the refusal channel mnemopi
 * hands it. `host.sent` names each part of the summary that went out, and `host.dispatched` counts the requests `hold`
 * was told went out. The hold refuses once, at its first ask after one part went out, and admits every other ask.
 */
function hostOnHeldTransport(refuse: () => Promise<never> = () => Promise.reject("HTTP 503 Service Unavailable")) {
	const host = { sent: [] as string[], dispatched: 0 };
	let refused = false;
	const hold: DispatchHold = Object.assign(
		() => {
			if (refused || host.sent.length !== 1) return;
			refused = true;
			return refuse();
		},
		{
			onDispatch: () => {
				host.dispatched++;
			},
		},
	);
	const transport = transportFetch(
		HOST_WIRE_MODEL,
		async (_input, init) => {
			const part = summaryPart(String(init?.body));
			host.sent.push(part);
			return completionStream(summaryReply(String(init?.body)));
		},
		hold,
	);
	const completion = async (
		prompt: string,
		opts?: { beforeDispatch?: DispatchHold; onDispatchRefusal?: (error: unknown) => void },
	): Promise<string | null> => {
		try {
			const message = await completeSimple(
				HOST_WIRE_MODEL,
				{ messages: [{ role: "user", content: prompt, timestamp: 0 }] },
				{
					apiKey: "k",
					fetch: transport,
					beforeDispatch: opts?.beforeDispatch,
					onDispatchRefusal: opts?.onDispatchRefusal,
				},
			);
			if (message.stopReason !== "stop") return null;
			return message.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("");
		} catch {
			return null;
		}
	};
	return { host, hold, completion };
}

const completionRefusals = [
	["Error", new Error("HTTP 503 Service Unavailable")],
	["string", "HTTP 503 Service Unavailable"],
	["undefined", undefined],
] as const;

describe("local LLM TypeScript port", () => {
	it("reports remote availability and calls OpenAI-compatible HTTP", async () => {
		process.env.MNEMOPI_LLM_BASE_URL = "http://local-llm/v1";
		process.env.MNEMOPI_LLM_API_KEY = "sk-test";
		process.env.MNEMOPI_LLM_MODEL = "test-model";
		let auth = "";
		let model = "";
		const fetchMock: FetchImpl = async (_input, init?) => {
			auth = new Headers(init?.headers).get("authorization") ?? "";
			model = (JSON.parse(String(init?.body)) as { model: string }).model;
			return new Response(JSON.stringify({ choices: [{ message: { content: "Remote summary." } }] }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		};

		expect(llmAvailable()).toBe(true);
		expect(await callRemoteLlm("Test prompt", 0.2, { fetch: fetchMock })).toBe("Remote summary.");
		expect(auth).toBe("Bearer sk-test");
		expect(model).toBe("test-model");
	});

	it("removes leading reasoning blocks from remote summaries", async () => {
		process.env.MNEMOPI_LLM_BASE_URL = "http://reasoning-llm/v1";
		const fetchMock: FetchImpl = async () =>
			new Response(
				JSON.stringify({
					choices: [
						{
							message: {
								content:
									"<think>\nThe user requested a one-sentence summary.\n</think>\nMnemopi uses multilingual-e5-large.",
							},
						},
					],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);

		expect(await summarizeMemories(["Mnemopi uses multilingual-e5-large."], "", { fetch: fetchMock })).toBe(
			"Mnemopi uses multilingual-e5-large.",
		);
	});

	it("preserves a literal think tag that follows real content", () => {
		expect(cleanOutput("The XML tag is <think>keep</think>")).toBe("The XML tag is <think>keep</think>");
	});

	it("uses host backend before remote and skips remote on host miss", async () => {
		process.env.MNEMOPI_LLM_ENABLED = "true";
		process.env.MNEMOPI_HOST_LLM_ENABLED = "true";
		process.env.MNEMOPI_LLM_BASE_URL = "http://remote/v1";
		let calls = 0;
		const fetchMock: FetchImpl = async () => {
			calls += 1;
			return new Response(JSON.stringify({ choices: [{ message: { content: "Remote summary." } }] }), {
				status: 200,
			});
		};

		setHostLlmBackend(new CallableLlmBackend("host", () => "Host summary."));
		expect(await summarizeMemories(["Memory one"], "", { fetch: fetchMock })).toBe("Host summary.");
		expect(calls).toBe(0);

		setHostLlmBackend(new CallableLlmBackend("host", () => null));
		expect(await summarizeMemories(["Memory one"], "", { fetch: fetchMock })).toBeNull();
		expect(calls).toBe(0);
	});

	it("renders host sleep prompt override without chat-template tokens", () => {
		process.env.MNEMOPI_SLEEP_PROMPT = "Write in German. Source={source}. Memories:\n{memories}";
		expect(buildHostPrompt(["User prefers tea"], "profile")).toBe(
			"Write in German. Source=profile. Memories:\n- User prefers tea",
		);
	});

	it("expands chunk budget when host backend will handle calls", () => {
		process.env.MNEMOPI_LLM_ENABLED = "true";
		process.env.MNEMOPI_HOST_LLM_ENABLED = "true";
		process.env.MNEMOPI_HOST_LLM_N_CTX = "32000";
		process.env.MNEMOPI_LLM_N_CTX = "2048";
		setHostLlmBackend(new CallableLlmBackend("host", () => "x"));
		const hostChunks = chunkMemoriesByBudget(["x".repeat(10_000)]);
		resetHostLlmBackendForTests();
		const localChunks = chunkMemoriesByBudget(["x".repeat(10_000)]);
		expect(hostChunks).toHaveLength(1);
		expect(localChunks).toHaveLength(0);
	});

	it("uses a constructor-scoped completion function instead of remote URL settings", async () => {
		process.env.MNEMOPI_LLM_ENABLED = "true";
		process.env.MNEMOPI_LLM_BASE_URL = "http://remote.example/v1";
		let fetchCalls = 0;
		const fetchMock: FetchImpl = async () => {
			fetchCalls += 1;
			throw new Error("remote should not be called");
		};
		const memory = new Mnemopi({
			dbPath: tempDbPath(),
			llm: async (prompt, opts) => `fn:${prompt}:${opts?.maxTokens ?? 0}`,
		});
		try {
			const text = await withMnemopiRuntimeOptions(memory.runtimeOptions, () =>
				complete("hello", 0.3, { fetch: fetchMock }),
			);
			expect(text).toBe("fn:hello:2048");
			expect(fetchCalls).toBe(0);
		} finally {
			memory.close();
		}
	});

	it("uses a constructor-scoped pi-ai Model instance", async () => {
		const model = createMockModel({
			handler: () => ({ content: ["model summary"] }),
		});
		const memory = new Mnemopi({ dbPath: tempDbPath(), llm: model });
		try {
			const text = await withMnemopiRuntimeOptions(memory.runtimeOptions, () => complete("hello"));
			expect(text).toBe("model summary");
		} finally {
			memory.close();
		}
	});

	it("lets llm:false override remote environment defaults", async () => {
		process.env.MNEMOPI_LLM_ENABLED = "true";
		process.env.MNEMOPI_LLM_BASE_URL = "http://remote.example/v1";
		let fetchCalls = 0;
		const fetchMock: FetchImpl = async () => {
			fetchCalls += 1;
			throw new Error("remote should not be called");
		};
		const memory = new Mnemopi({ dbPath: tempDbPath(), llm: false });
		try {
			const text = await withMnemopiRuntimeOptions(memory.runtimeOptions, () =>
				complete("hello", 0.3, { fetch: fetchMock }),
			);
			expect(text).toBeNull();
			expect(fetchCalls).toBe(0);
		} finally {
			memory.close();
		}
	});

	for (const failure of ["synchronous throw", "asynchronous rejection"] as const) {
		it.each(completionRefusals)(
			`stops later chunks and reduction after a configured completion reports %s then fails by ${failure}`,
			async (_kind, refusal) => {
				const invoked: string[] = [];
				const sent: string[] = [];
				const reported: unknown[] = [];
				let refused = false;
				const hold: DispatchHold = () => {
					if (refused || sent.length !== 1) return;
					refused = true;
					throw refusal;
				};
				const scope = {
					beforeDispatch: hold,
					llm: {
						complete: (
							prompt: string,
							opts?: { beforeDispatch?: DispatchHold; onDispatchRefusal?: (error: unknown) => void },
						) => {
							invoked.push(summaryPart(prompt));
							try {
								opts?.beforeDispatch?.();
							} catch (error) {
								reported.push(error);
								opts?.onDispatchRefusal?.(error);
								const cleanupError = new Error("custom completion cleanup failed");
								if (failure === "synchronous throw") throw cleanupError;
								return Promise.reject(cleanupError);
							}
							sent.push(summaryPart(prompt));
							return summaryReply(prompt);
						},
					},
				};
				const run = () => withMnemopiRuntimeOptions(scope, () => summarizeMemories(CHUNKED_MEMORIES));
				const summary = await run().catch(error => ({ unexpectedRejection: error }));
				expect({ summary, invoked, sent, reported }).toEqual({
					summary: null,
					invoked: ["alpha", "beta"],
					sent: ["alpha"],
					reported: [refusal],
				});
				invoked.length = 0;
				sent.length = 0;
				expect({ summary: await run(), invoked, sent }).toEqual({
					summary: "final summary",
					invoked: ["alpha", "beta", "gamma", "reduction"],
					sent: ["alpha", "beta", "gamma", "reduction"],
				});
			},
		);

		it(`reduces later chunks after an ordinary configured completion ${failure} without a refusal (control)`, async () => {
			const invoked: string[] = [];
			let failed = false;
			const scope = {
				llm: {
					complete: (prompt: string) => {
						invoked.push(summaryPart(prompt));
						if (!failed) {
							failed = true;
							const error = new Error("custom completion unavailable");
							if (failure === "synchronous throw") throw error;
							return Promise.reject(error);
						}
						if (summaryPart(prompt) === "reduction") {
							expect(prompt).not.toContain("summary of alpha");
							expect(prompt).toContain("summary of beta");
							expect(prompt).toContain("summary of gamma");
						}
						return summaryReply(prompt);
					},
				},
			};
			const summary = await withMnemopiRuntimeOptions(scope, () => summarizeMemories(CHUNKED_MEMORIES)).catch(
				error => ({ unexpectedRejection: error }),
			);
			expect({ summary, invoked }).toEqual({
				summary: "final summary",
				invoked: ["alpha", "beta", "gamma", "reduction"],
			});
			expect(await withMnemopiRuntimeOptions(scope, () => complete("gamma: later valid call"))).toBe(
				"summary of gamma",
			);
		});
	}

	it("does not swallow option getter failures as custom invocation misses", async () => {
		const configurationFailure = new Error("maxTokens configuration getter failed");
		let invoked = 0;
		const pending = withMnemopiRuntimeOptions(
			{
				llm: {
					complete: () => {
						invoked++;
						return "must not be called";
					},
				},
			},
			() =>
				callConfiguredCompletion("configuration control", 0.3, {
					get maxTokens(): number {
						throw configurationFailure;
					},
				}),
		);
		expect(await pending.catch(error => error)).toBe(configurationFailure);
		expect(invoked).toBe(0);
	});
	// Failure mode: the host backend is handed the instance's hold and a channel for the refusals it meets
	// (`opts.onDispatchRefusal`). It reports the refusal there and returns null, and summarizeMemories() went on to its
	// later chunks and to the reduction, which the hold then admitted. A later call is a new request.
	it("sends the host backend no later chunk or reduction of a summary whose first chunk its hold refused once", async () => {
		enableChunkingHostBackend();
		const sent: string[] = [];
		setHostLlmBackend(
			new CallableLlmBackend("host", async (prompt, opts) => {
				try {
					await opts?.beforeDispatch?.();
				} catch (error) {
					opts?.onDispatchRefusal?.(error);
					return null;
				}
				const part = summaryPart(prompt);
				sent.push(part);
				return summaryReply(prompt);
			}),
		);
		let refused = false;
		const hold: DispatchHold = () => {
			if (refused) return;
			refused = true;
			return Promise.reject("HTTP 503 Service Unavailable");
		};
		const run = () => withMnemopiRuntimeOptions({ beforeDispatch: hold }, () => summarizeMemories(CHUNKED_MEMORIES));

		expect({ summary: await run(), sent }).toEqual({ summary: null, sent: [] });

		sent.length = 0;
		expect({ summary: await run(), sent }).toEqual({
			summary: "final summary",
			sent: ["alpha", "beta", "gamma", "reduction"],
		});
	});

	// The host backend's genuine miss on one chunk leaves that chunk without a summary; the others are still summarized
	// and reduced.
	it("summarizes and reduces the other chunks when the host backend misses one (control)", async () => {
		enableChunkingHostBackend();
		const sent: string[] = [];
		setHostLlmBackend(
			new CallableLlmBackend("host", async (prompt, opts) => {
				await opts?.beforeDispatch?.();
				const part = summaryPart(prompt);
				sent.push(part);
				if (part === "alpha") return null;
				return summaryReply(prompt);
			}),
		);

		const summary = await withMnemopiRuntimeOptions({ beforeDispatch: () => {} }, () =>
			summarizeMemories(CHUNKED_MEMORIES),
		);
		expect({ summary, sent }).toEqual({ summary: "final summary", sent: ["alpha", "beta", "gamma", "reduction"] });
	});

	// Failure mode: a host completion handed the instance's hold got another hold in its place. A request it sent
	// through its own transport, which already holds on the instance's hold, then carried two holds for one gate: the
	// gate was asked twice for each send and told twice that each request went out. The refusal that request meets
	// reaches the summary through `opts.onDispatchRefusal` and ends it; a later call is a new request.
	it.each(["a configured completion", "the host backend"] as const)(
		"keeps the instance's hold one hold when %s sends a summary through a transport already holding on it",
		async path => {
			const { host, hold, completion } = hostOnHeldTransport();
			if (path === "the host backend") {
				enableChunkingHostBackend();
				setHostLlmBackend(new CallableLlmBackend("host", completion));
			}
			const scope =
				path === "the host backend"
					? { beforeDispatch: hold }
					: { llm: { complete: completion }, beforeDispatch: hold };
			const run = () => withMnemopiRuntimeOptions(scope, () => summarizeMemories(CHUNKED_MEMORIES));

			expect({ summary: await run(), ...host }).toEqual({ summary: null, sent: ["alpha"], dispatched: 1 });

			host.sent.length = 0;
			host.dispatched = 0;
			expect({ summary: await run(), ...host }).toEqual({
				summary: "final summary",
				sent: ["alpha", "beta", "gamma", "reduction"],
				dispatched: 4,
			});
		},
	);

	for (const route of ["configured function", "host backend"] as const) {
		it.each(completionRefusals)(
			`does not reissue complete() through the ${route} after its transport refuses with %s`,
			async (_kind, refusal) => {
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<never>();
				const { host, hold, completion } = hostOnHeldTransport(() => {
					entered.resolve();
					return release.promise;
				});
				if (route === "host backend") {
					enableChunkingHostBackend();
					setHostLlmBackend(new CallableLlmBackend("host", completion));
				}
				const scope =
					route === "host backend"
						? { beforeDispatch: hold }
						: { llm: { complete: completion }, beforeDispatch: hold };
				await withMnemopiRuntimeOptions(scope, () => complete("alpha: first explicit request"));
				const refused = recordDispatchRefusal(undefined);
				// This consumer retries an ordinary miss, but not a completion whose send was refused.
				const run = withMnemopiRuntimeOptions(scope, async () => {
					const text = await complete("beta: held request", 0.3, { onDispatchRefusal: refused.refuse });
					return text === null && refused.refusal === undefined ? complete("gamma: automatic fallback") : text;
				});
				await entered.promise;
				release.reject(refusal);

				expect({ text: await run, ...host }).toEqual({ text: null, sent: ["alpha"], dispatched: 1 });
				expect(refused.refusal).toEqual({ error: refusal });
				expect(await withMnemopiRuntimeOptions(scope, () => complete("gamma: later explicit request"))).toBe(
					"summary of gamma",
				);
				expect(host.sent).toEqual(["alpha", "gamma"]);
			},
		);
	}

	for (const route of ["configured model", "remote endpoint"] as const) {
		it.each(completionRefusals)(
			`does not reissue complete() through the ${route} after its hold refuses with %s`,
			async (_kind, refusal) => {
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const mock = createMockModel({
					handler: { content: ["<think>private reasoning</think>Recovered summary."] },
				});
				let held = true;
				let sends = 0;
				const hold: DispatchHold = () => {
					if (!held) return;
					entered.resolve();
					return release.promise;
				};
				const fetchMock: FetchImpl = async (_input, init) => {
					const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
					expect(body.messages[0]?.content).toContain("request");
					sends++;
					return new Response(
						JSON.stringify({
							choices: [{ message: { content: "<think>private reasoning</think>Recovered summary." } }],
						}),
						{ headers: { "content-type": "application/json" } },
					);
				};
				const scope = {
					beforeDispatch: hold,
					llm: route === "configured model" ? { model: mock } : { baseUrl: "https://mnemopi.invalid/v1" },
				};
				const refused = recordDispatchRefusal(undefined);
				const run = withMnemopiRuntimeOptions(scope, async () => {
					const text = await complete("held request", 0.3, {
						fetch: fetchMock,
						onDispatchRefusal: refused.refuse,
					});
					return text === null && refused.refusal === undefined
						? complete("automatic fallback request", 0.3, { fetch: fetchMock })
						: text;
				});
				await entered.promise;
				held = false;
				release.reject(refusal);

				expect({ text: await run, sends, modelCalls: mock.calls.length }).toEqual({
					text: null,
					sends: 0,
					modelCalls: 0,
				});
				expect(refused.refusal).toEqual({ error: refusal });
				expect(
					await withMnemopiRuntimeOptions(scope, () =>
						complete("later explicit request", 0.3, { fetch: fetchMock }),
					),
				).toBe("Recovered summary.");
			},
		);
	}

	it.each(["configured function", "host backend", "configured model", "remote endpoint"] as const)(
		"lets a complete() consumer retry an ordinary miss from the %s (control)",
		async route => {
			let attempts = 0;
			const missedThenAnswered = () => (++attempts === 1 ? null : "<think>discard this</think>Recovered summary.");
			const mock = createMockModel({
				responses: [
					{ stopReason: "error", errorMessage: "400 Bad Request: invalid input" },
					{ content: ["<think>discard this</think>Recovered summary."] },
				],
			});
			if (route === "host backend") {
				enableChunkingHostBackend();
				setHostLlmBackend(new CallableLlmBackend("host", missedThenAnswered));
			}
			const llm =
				route === "configured function"
					? { complete: missedThenAnswered }
					: route === "configured model"
						? { model: mock }
						: route === "remote endpoint"
							? { baseUrl: "https://mnemopi-control.invalid/v1" }
							: undefined;
			const fetchMock: FetchImpl = async () =>
				++attempts === 1
					? new Response(null, { status: 400 })
					: new Response(
							JSON.stringify({
								choices: [{ message: { content: "<think>discard this</think>Recovered summary." } }],
							}),
						);
			const refused = recordDispatchRefusal(undefined);
			const text = await withMnemopiRuntimeOptions({ llm }, async () => {
				const first = await complete("first request", 0.3, { fetch: fetchMock, onDispatchRefusal: refused.refuse });
				return first === null && refused.refusal === undefined
					? complete("fallback request", 0.3, { fetch: fetchMock })
					: first;
			});
			expect({ text, refusal: refused.refusal }).toEqual({
				text: route === "host backend" ? "<think>discard this</think>Recovered summary." : "Recovered summary.",
				refusal: undefined,
			});
			expect(route === "configured model" ? mock.calls.length : attempts).toBe(2);
		},
	);
});
