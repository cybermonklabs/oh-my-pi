/**
 * After a classifier refusal the turn sends no request to the model that refused, under any name: an alias, a
 * spelling without the revision suffix, the same model on another provider or on another route of it. A different
 * product of the same class, family and revision is still asked.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model, ModelUsageHealth } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { formatModelString, resolveModelOverride } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { restoreEnvValue } from "./helpers/settings-test-state";

const WAIT_MS = 4_000;

const CLASSIFIER_REFUSAL: MockResponse = {
	content: [{ type: "thinking", thinking: "Classifier evaluation before refusal." }],
	stopReason: "error",
	stopDetails: { type: "refusal", category: "cyber", explanation: "Classifier declined this turn." },
	errorMessage: "Refusal (cyber): Classifier declined this turn.",
};
const SERVER_ERROR = "500 Internal Server Error";

function bundled(provider: string, id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Expected the bundled model ${provider}/${id}`);
	return model;
}

const PRIMARY = bundled("anthropic", "claude-sonnet-4-5");
const FALLBACK = bundled("openai", "gpt-4o-mini");
const NEXT_FALLBACK = bundled("google", "gemini-2.5-flash");
const CODEX_FALLBACK = bundled("openai", "gpt-5.5");
const VERTEX_PRIMARY = bundled("google-vertex", "claude-opus-4-8@default");
const GATEWAY_GPT_5_6 = bundled("cloudflare-ai-gateway", "openai/gpt-5.6");
const OPENROUTER_OPUS = bundled("openrouter", "anthropic/claude-opus-4.8");
const OPENROUTER_OPUS_FAST: Model = { ...OPENROUTER_OPUS, id: `${OPENROUTER_OPUS.id}-fast` };
const OPENROUTER_OPUS_BATCH: Model = { ...OPENROUTER_OPUS, id: `${OPENROUTER_OPUS.id}:batch` };

const DEPLETED_USAGE: ModelUsageHealth = {
	state: "depleted",
	accounts: [{ credentialId: 1, credentialType: "oauth", state: "depleted" }],
};

function chainOf(...models: Model[]): Record<string, string[]> {
	return { default: models.map(formatModelString) };
}

/**
 * A stream that ends with a provider error stamped with the requested model's
 * identity, so the retry classifier reads it as that model's failure, with its
 * HTTP status when one is given.
 */
function providerErrorStream(model: Model, errorMessage: string, errorStatus?: number): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		const failure: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			errorMessage,
			errorStatus,
			timestamp: Date.now(),
		};
		stream.push({ type: "error", reason: "error", error: failure });
	});
	return stream;
}

/**
 * An agent on `primary` that records each requested `provider/id`. Every
 * request to `primary` fails with `failure`; every other model answers.
 */
function createWalkAgent(
	primary: Model,
	requestedModels: string[],
	failure: MockResponse | ((model: Model) => AssistantMessageEventStream),
): Agent {
	const mock = createMockModel();
	return new Agent({
		getApiKey: model => `${model.provider}-test-key`,
		initialState: { model: primary, systemPrompt: ["Test"], tools: [], messages: [] },
		streamFn: (model, context, options) => {
			requestedModels.push(formatModelString(model));
			if (model.provider === primary.provider && model.id === primary.id) {
				if (typeof failure === "function") return failure(model);
				mock.push(failure);
			} else {
				mock.push({ content: ["answered"] });
			}
			return mock.stream(model, context, options);
		},
	});
}

/**
 * An agent on `primary` that records each requested `provider/id`. Every
 * request to a model of `refusing` ends with a classifier refusal; every
 * other model answers.
 */
function createRefusalAgent(primary: Model, requestedModels: string[], refusing: readonly Model[]): Agent {
	const mock = createMockModel();
	const refusingModels = new Set(refusing.map(formatModelString));
	return new Agent({
		getApiKey: model => `${model.provider}-test-key`,
		initialState: { model: primary, systemPrompt: ["Test"], tools: [], messages: [] },
		streamFn: (model, context, options) => {
			requestedModels.push(formatModelString(model));
			mock.push(refusingModels.has(formatModelString(model)) ? CLASSIFIER_REFUSAL : { content: ["answered"] });
			return mock.stream(model, context, options);
		},
	});
}

function walkSettings(primary: Model, values: Readonly<Record<string, unknown>>): Settings {
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.baseDelayMs": 1,
		"retry.usageAwareFallback": true,
		...values,
	});
	settings.setModelRole("default", formatModelString(primary));
	return settings;
}

function modelOf(session: AgentSession): string | undefined {
	return session.model ? formatModelString(session.model) : undefined;
}

function lastAssistant(session: AgentSession): AssistantMessage {
	const last = session.messages.at(-1);
	if (last?.role !== "assistant") throw new Error("Expected the turn to end on an assistant message");
	return last;
}

async function runTurn(session: AgentSession, text: string): Promise<void> {
	await withTimeout(session.prompt(text), WAIT_MS, "The prompt did not settle");
	await withTimeout(session.waitForIdle(), WAIT_MS, "The session did not settle");
}

interface WalkRun {
	session: AgentSession;
	sessionManager: SessionManager;
	/** The `to` of each `retry_fallback_applied` event, in order. */
	fallbacks: string[];
}

describe("a model that refused is not asked again in the turn, under any name", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;
	let savedVertexEnv: (readonly [string, string | undefined])[] = [];

	// One registry for the file: building it indexes every bundled model. Each
	// test resets the fallback cooldowns the walk leaves on it.
	beforeAll(async () => {
		tempDir = TempDir.createSync("pi-refused-product-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		for (const provider of [PRIMARY.provider, FALLBACK.provider, NEXT_FALLBACK.provider]) {
			authStorage.keys.setRuntime(provider, `${provider}-test-key`);
		}
		// `VERTEX_PRIMARY` is a Vertex partner row, whose address is a
		// `{project}`/`{location}` URL template: the registry offers such a row
		// only when both are set as it builds its catalog.
		savedVertexEnv = ["GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION"].map(key => [key, process.env[key]] as const);
		restoreEnvValue("GOOGLE_CLOUD_PROJECT", "test-project");
		restoreEnvValue("GOOGLE_CLOUD_LOCATION", "us-east5");
		// Routes no longer have their own bundled rows. Register these literal
		// ids so the refusal test exercises both routes, not a fuzzy base match.
		const modelsPath = path.join(tempDir.path(), "models.yml");
		await Bun.write(
			modelsPath,
			Bun.YAML.stringify({
				providers: {
					openrouter: {
						api: "openai-completions",
						baseUrl: OPENROUTER_OPUS.baseUrl,
						apiKey: `${OPENROUTER_OPUS.provider}-test-key`,
						models: [OPENROUTER_OPUS_FAST, OPENROUTER_OPUS_BATCH].map(model => ({
							id: model.id,
							contextWindow: model.contextWindow,
							maxTokens: model.maxTokens,
						})),
					},
				},
			}),
		);
		modelRegistry = new ModelRegistry(authStorage, modelsPath);
		expect(modelRegistry.getError()).toBeUndefined();
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
		for (const [key, value] of savedVertexEnv) restoreEnvValue(key, value);
	});

	beforeEach(() => {
		modelRegistry.clearSuppressedSelectors();
	});

	afterEach(async () => {
		if (session) {
			await session.dispose();
			session = undefined;
		}
		vi.restoreAllMocks();
		authStorage.keys.removeRuntime(VERTEX_PRIMARY.provider);
		authStorage.keys.removeRuntime(GATEWAY_GPT_5_6.provider);
		authStorage.keys.removeRuntime(OPENROUTER_OPUS_FAST.provider);
	});

	/** Answers each usage read by the model's `provider/id`; a model `answers` does not name reads healthy. */
	function stubUsageReads(answers: Record<string, ModelUsageHealth>): void {
		vi.spyOn(modelRegistry.authStorage.health, "model").mockImplementation(
			async (provider, options) => answers[`${provider}/${options.modelId}`] ?? { state: "healthy", accounts: [] },
		);
	}

	function startSession(agent: Agent, settings: Settings): WalkRun {
		const sessionManager = SessionManager.inMemory();
		const started = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
		});
		session = started;
		const fallbacks: string[] = [];
		started.subscribe(event => {
			if (event.type === "retry_fallback_applied") fallbacks.push(event.to);
		});
		return { session: started, sessionManager, fallbacks };
	}

	it("passes over an alias of a model that refused in the turn when the fallback refuses too, to the model after it", async () => {
		// The primary refuses, and the refusal walk moves to the fallback, which
		// refuses too. The fallback's own chain names `pi/default`, which
		// resolves to the primary, and then the next fallback. A refusal walk
		// sends no request to a model that refused in the turn, under any name:
		// it passes over the alias and answers from the next fallback. The
		// catalog gives this primary no revision, so only its `provider/id`
		// matches the alias. No refusal here carries a fallback credit, so no
		// credit holds a model back.
		stubUsageReads({});
		const requestedModels: string[] = [];
		const run = startSession(
			createRefusalAgent(FALLBACK, requestedModels, [FALLBACK, PRIMARY]),
			walkSettings(FALLBACK, {
				"retry.maxRetries": 1,
				"retry.fallbackChains": {
					default: [formatModelString(PRIMARY)],
					[formatModelString(PRIMARY)]: ["pi/default", formatModelString(NEXT_FALLBACK)],
				},
			}),
		);

		await runTurn(run.session, "Recover from two refusals");

		// The first refusal gets its one same-model retry (`retry.maxRetries: 1`), refused too.
		expect(requestedModels).toEqual([
			formatModelString(FALLBACK),
			formatModelString(FALLBACK),
			formatModelString(PRIMARY),
			formatModelString(NEXT_FALLBACK),
		]);
		expect(run.fallbacks).toEqual([formatModelString(PRIMARY), formatModelString(NEXT_FALLBACK)]);
		expect(modelOf(run.session)).toBe(formatModelString(NEXT_FALLBACK));
		expect(lastAssistant(run.session).stopReason).toBe("stop");
	});

	it("passes over a model that refused in the turn under a spelling without its revision suffix, to the model after it", async () => {
		// The primary is Vertex's `claude-opus-4-8@default`, which the catalog's
		// revision suffix lets `google-vertex/claude-opus-4-8` name too. The
		// primary refuses, and the refusal walk moves to the fallback, which
		// refuses too. The fallback's own chain names the primary without the
		// suffix, and then the next fallback: the walk passes over that entry and
		// answers from the next fallback.
		authStorage.keys.setRuntime(VERTEX_PRIMARY.provider, `${VERTEX_PRIMARY.provider}-test-key`);
		stubUsageReads({});
		const unsuffixed = "google-vertex/claude-opus-4-8";
		const settings = walkSettings(VERTEX_PRIMARY, {
			"retry.maxRetries": 1,
			"retry.fallbackChains": {
				default: [formatModelString(FALLBACK)],
				[formatModelString(FALLBACK)]: [unsuffixed, formatModelString(NEXT_FALLBACK)],
			},
		});
		// The entry names the primary.
		const named = resolveModelOverride([unsuffixed], modelRegistry, settings).model;
		expect(named && formatModelString(named)).toBe(formatModelString(VERTEX_PRIMARY));
		const requestedModels: string[] = [];
		const run = startSession(
			createRefusalAgent(VERTEX_PRIMARY, requestedModels, [VERTEX_PRIMARY, FALLBACK]),
			settings,
		);

		await runTurn(run.session, "Recover from two refusals");

		expect(requestedModels).toEqual([
			formatModelString(VERTEX_PRIMARY),
			formatModelString(VERTEX_PRIMARY),
			formatModelString(FALLBACK),
			formatModelString(NEXT_FALLBACK),
		]);
		expect(run.fallbacks).toEqual([formatModelString(FALLBACK), formatModelString(NEXT_FALLBACK)]);
		expect(modelOf(run.session)).toBe(formatModelString(NEXT_FALLBACK));
		expect(lastAssistant(run.session).stopReason).toBe("stop");
	});

	it("passes over the same model on another provider as a model that refused in the turn, to the model after it", async () => {
		// The primary is Anthropic's Claude Opus 4.8, and Vertex's
		// `claude-opus-4-8@default` is that model on another provider: the two
		// share the catalog's product key, which is the class, family and
		// revision and the words of the served id that name the product. The
		// primary refuses, and the refusal walk moves to the fallback, which
		// refuses too.
		// The fallback's own chain names the Vertex model, and then the next
		// fallback: the walk passes over the Vertex model and answers from the
		// next fallback.
		const opus = bundled("anthropic", "claude-opus-4-8");
		expect(VERTEX_PRIMARY.identity).toEqual(opus.identity);
		authStorage.keys.setRuntime(VERTEX_PRIMARY.provider, `${VERTEX_PRIMARY.provider}-test-key`);
		stubUsageReads({});
		const requestedModels: string[] = [];
		const run = startSession(
			createRefusalAgent(opus, requestedModels, [opus, FALLBACK]),
			walkSettings(opus, {
				"retry.maxRetries": 1,
				"retry.fallbackChains": {
					default: [formatModelString(FALLBACK)],
					[formatModelString(FALLBACK)]: [formatModelString(VERTEX_PRIMARY), formatModelString(NEXT_FALLBACK)],
				},
			}),
		);

		await runTurn(run.session, "Recover from two refusals");

		expect(requestedModels).toEqual([
			formatModelString(opus),
			formatModelString(opus),
			formatModelString(FALLBACK),
			formatModelString(NEXT_FALLBACK),
		]);
		expect(run.fallbacks).toEqual([formatModelString(FALLBACK), formatModelString(NEXT_FALLBACK)]);
		expect(modelOf(run.session)).toBe(formatModelString(NEXT_FALLBACK));
		expect(lastAssistant(run.session).stopReason).toBe("stop");
	});

	it("passes over a refused model after a spent fallback, to the model after it", async () => {
		stubUsageReads({ [formatModelString(CODEX_FALLBACK)]: DEPLETED_USAGE });
		const requestedModels: string[] = [];
		const run = startSession(
			createRefusalAgent(PRIMARY, requestedModels, [PRIMARY, NEXT_FALLBACK]),
			walkSettings(PRIMARY, {
				"retry.maxRetries": 1,
				"retry.fallbackChains": {
					default: [formatModelString(NEXT_FALLBACK)],
					[formatModelString(NEXT_FALLBACK)]: [formatModelString(CODEX_FALLBACK)],
					[formatModelString(CODEX_FALLBACK)]: [formatModelString(PRIMARY), formatModelString(FALLBACK)],
				},
			}),
		);

		await runTurn(run.session, "Recover from two refusals");

		expect(requestedModels).toEqual([
			formatModelString(PRIMARY),
			formatModelString(PRIMARY),
			formatModelString(NEXT_FALLBACK),
			formatModelString(FALLBACK),
		]);
		expect(run.fallbacks).toEqual([formatModelString(NEXT_FALLBACK), formatModelString(FALLBACK)]);
		expect(modelOf(run.session)).toBe(formatModelString(FALLBACK));
		expect(lastAssistant(run.session).stopReason).toBe("stop");
	});

	for (const [condition, read, policy] of [
		[
			"at the reserve under the auto reserve policy",
			{
				state: "reserve",
				accounts: [{ credentialId: 1, credentialType: "oauth", state: "reserve", remainingFraction: 0.05 }],
			},
			"auto",
		],
		[
			"at the reserve with no confirmer",
			{
				state: "reserve",
				accounts: [{ credentialId: 1, credentialType: "oauth", state: "reserve", remainingFraction: 0.05 }],
			},
			"confirm",
		],
	] satisfies [string, ModelUsageHealth, "auto" | "confirm"][]) {
		it(`passes over a model that refused in the turn and a fallback at its reserve, to the model after it (${condition})`, async () => {
			// The primary refuses. The route choice passes over the fallback, which is at its reserve (or held by a
			// short block) while a later candidate is not. The fallback's own chain names
			// `pi/default`, which resolves to the primary, and then the next fallback: the primary refused in the
			// turn and is passed over, and the next fallback answers. No request reaches the fallback, and the
			// session moves only onto the next fallback. The session has no confirmer, so `confirm` applies the
			// reserve rule as `auto` does.
			stubUsageReads({ [formatModelString(FALLBACK)]: read });
			const requestedModels: string[] = [];
			const run = startSession(
				createRefusalAgent(PRIMARY, requestedModels, [PRIMARY]),
				walkSettings(PRIMARY, {
					"retry.maxRetries": 1,
					"retry.usageReservePolicy": policy,
					"retry.fallbackChains": {
						default: [formatModelString(FALLBACK)],
						[formatModelString(FALLBACK)]: ["pi/default", formatModelString(NEXT_FALLBACK)],
					},
				}),
			);

			await runTurn(run.session, "Recover from the refusal");

			// The refusal gets its one same-model retry (`retry.maxRetries: 1`), refused too.
			expect(requestedModels).toEqual([
				formatModelString(PRIMARY),
				formatModelString(PRIMARY),
				formatModelString(NEXT_FALLBACK),
			]);
			expect(run.fallbacks).toEqual([formatModelString(NEXT_FALLBACK)]);
			expect(modelOf(run.session)).toBe(formatModelString(NEXT_FALLBACK));
			expect(lastAssistant(run.session).stopReason).toBe("stop");
		});
	}

	it("passes over a model that refused in the turn when a later fallback fails with another error, to the model after it", async () => {
		// The primary refuses, and the refusal walk moves to the fallback, which
		// fails with a server error. The walk after that failure is no refusal
		// walk, and it still sends no request to a model that refused in the
		// turn: it passes over `pi/default`, which resolves to the primary, and
		// answers from the next fallback.
		stubUsageReads({});
		const requestedModels: string[] = [];
		const mock = createMockModel();
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model: PRIMARY, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (model, context, options) => {
				requestedModels.push(formatModelString(model));
				if (model.provider === FALLBACK.provider && model.id === FALLBACK.id) {
					return providerErrorStream(model, SERVER_ERROR, 500);
				}
				mock.push(
					model.provider === PRIMARY.provider && model.id === PRIMARY.id
						? CLASSIFIER_REFUSAL
						: { content: ["answered"] },
				);
				return mock.stream(model, context, options);
			},
		});
		const run = startSession(
			agent,
			walkSettings(PRIMARY, {
				"retry.maxRetries": 2,
				"retry.fallbackChains": {
					default: [formatModelString(FALLBACK)],
					[formatModelString(FALLBACK)]: ["pi/default", formatModelString(NEXT_FALLBACK)],
				},
			}),
		);

		await runTurn(run.session, "Recover from the refusal and the server error");

		// The refusal gets its two same-model retries (`retry.maxRetries: 2`), refused too.
		expect(requestedModels).toEqual([
			formatModelString(PRIMARY),
			formatModelString(PRIMARY),
			formatModelString(PRIMARY),
			formatModelString(FALLBACK),
			formatModelString(NEXT_FALLBACK),
		]);
		expect(run.fallbacks).toEqual([formatModelString(FALLBACK), formatModelString(NEXT_FALLBACK)]);
		expect(modelOf(run.session)).toBe(formatModelString(NEXT_FALLBACK));
		expect(lastAssistant(run.session).stopReason).toBe("stop");
	});

	describe("a refusal and the models that share its catalog class, family and revision", () => {
		const GPT_5_6 = bundled("openai", "gpt-5.6");
		const OPUS = bundled("anthropic", "claude-opus-4-8");

		for (const product of [bundled("openai", "gpt-5.6-sol"), bundled("openai", "gpt-5.6-luna")]) {
			it(`steps a refusal of gpt-5.6 to ${product.id}, another product of the same class, family and revision`, async () => {
				// The catalog gives both models one class, family and revision, but
				// they are different products, so a refusal of one does not pass
				// over the other.
				const { class: vendor, family, revision } = GPT_5_6.identity;
				expect(product.identity).toMatchObject({ class: vendor, family, revision });
				stubUsageReads({});
				const requestedModels: string[] = [];
				const run = startSession(
					createRefusalAgent(GPT_5_6, requestedModels, [GPT_5_6]),
					walkSettings(GPT_5_6, { "retry.maxRetries": 1, "retry.fallbackChains": chainOf(product) }),
				);

				await runTurn(run.session, "Recover from the refusal");

				// The refusal gets its one same-model retry (`retry.maxRetries: 1`), refused too.
				expect(requestedModels).toEqual([
					formatModelString(GPT_5_6),
					formatModelString(GPT_5_6),
					formatModelString(product),
				]);
				expect(run.fallbacks).toEqual([formatModelString(product)]);
				expect(modelOf(run.session)).toBe(formatModelString(product));
				expect(lastAssistant(run.session).stopReason).toBe("stop");
			});
		}

		it("passes over the same model on a gateway as a model that refused in the turn, to the model after it", async () => {
			// The gateway serves gpt-5.6 itself. It has a key, so only the refusal
			// can pass it over.
			authStorage.keys.setRuntime(GATEWAY_GPT_5_6.provider, `${GATEWAY_GPT_5_6.provider}-test-key`);
			expect(modelRegistry.hasConfiguredAuth(GATEWAY_GPT_5_6)).toBe(true);
			stubUsageReads({});
			const requestedModels: string[] = [];
			const run = startSession(
				createRefusalAgent(GPT_5_6, requestedModels, [GPT_5_6]),
				walkSettings(GPT_5_6, {
					"retry.maxRetries": 1,
					"retry.fallbackChains": chainOf(GATEWAY_GPT_5_6, NEXT_FALLBACK),
				}),
			);

			await runTurn(run.session, "Recover from the refusal");

			expect(requestedModels).toEqual([
				formatModelString(GPT_5_6),
				formatModelString(GPT_5_6),
				formatModelString(NEXT_FALLBACK),
			]);
			expect(run.fallbacks).toEqual([formatModelString(NEXT_FALLBACK)]);
			expect(modelOf(run.session)).toBe(formatModelString(NEXT_FALLBACK));
			expect(lastAssistant(run.session).stopReason).toBe("stop");
		});

		for (const route of [OPENROUTER_OPUS_FAST, OPENROUTER_OPUS_BATCH]) {
			it(`can request ${route.id} through the fallback walk before its product refuses`, async () => {
				authStorage.keys.setRuntime(route.provider, `${route.provider}-test-key`);
				stubUsageReads({});
				const requestedModels: string[] = [];
				const run = startSession(
					createWalkAgent(OPUS, requestedModels, model => providerErrorStream(model, SERVER_ERROR, 500)),
					walkSettings(OPUS, {
						"retry.maxRetries": 1,
						"retry.fallbackChains": chainOf(route, NEXT_FALLBACK),
					}),
				);

				await runTurn(run.session, "Recover from the server error");

				expect(requestedModels).toEqual([formatModelString(OPUS), formatModelString(route)]);
				expect(run.fallbacks).toEqual([formatModelString(route)]);
				expect(modelOf(run.session)).toBe(formatModelString(route));
				expect(lastAssistant(run.session).stopReason).toBe("stop");
			});
		}

		it("passes over the routes of a model that refused in the turn, to the model after it", async () => {
			// OpenRouter's fast and batch routes of Claude Opus 4.8 serve the model
			// that refused. Both have a key, so only the refusal can pass them over.
			authStorage.keys.setRuntime(OPENROUTER_OPUS_FAST.provider, `${OPENROUTER_OPUS_FAST.provider}-test-key`);
			expect(modelRegistry.hasConfiguredAuth(OPENROUTER_OPUS_FAST)).toBe(true);
			expect(modelRegistry.hasConfiguredAuth(OPENROUTER_OPUS_BATCH)).toBe(true);
			for (const model of [OPENROUTER_OPUS_FAST, OPENROUTER_OPUS_BATCH]) {
				expect(resolveModelOverride([formatModelString(model)], modelRegistry).model?.id).toBe(model.id);
				expect(await modelRegistry.getApiKey(model)).toBe(`${model.provider}-test-key`);
			}
			stubUsageReads({});
			const requestedModels: string[] = [];
			const run = startSession(
				createRefusalAgent(OPUS, requestedModels, [OPUS]),
				walkSettings(OPUS, {
					"retry.maxRetries": 1,
					"retry.fallbackChains": chainOf(OPENROUTER_OPUS_FAST, OPENROUTER_OPUS_BATCH, NEXT_FALLBACK),
				}),
			);

			await runTurn(run.session, "Recover from the refusal");

			expect(requestedModels).toEqual([
				formatModelString(OPUS),
				formatModelString(OPUS),
				formatModelString(NEXT_FALLBACK),
			]);
			expect(run.fallbacks).toEqual([formatModelString(NEXT_FALLBACK)]);
			expect(modelOf(run.session)).toBe(formatModelString(NEXT_FALLBACK));
			expect(lastAssistant(run.session).stopReason).toBe("stop");
		});

		// OpenAI sends gpt-5.6-luna-pro upstream as gpt-5.6-luna, so its served id
		// names the base model, while OpenRouter sends the same model under the
		// row's own id.
		const LUNA = bundled("openai", "gpt-5.6-luna");
		const LUNA_PRO = bundled("openai", "gpt-5.6-luna-pro");
		const OPENROUTER_LUNA_PRO = bundled("openrouter", "openai/gpt-5.6-luna-pro");

		for (const [refusing, other] of [
			[LUNA_PRO, OPENROUTER_LUNA_PRO],
			[OPENROUTER_LUNA_PRO, LUNA_PRO],
		] as const) {
			it(`passes over ${formatModelString(other)} after ${formatModelString(refusing)} refuses, to the model after it`, async () => {
				// The two rows are one model. The chain entry has a key, so only the
				// refusal can pass it over.
				expect(LUNA_PRO.requestModelId).toBe(LUNA.id);
				expect(OPENROUTER_LUNA_PRO.requestModelId).toBeUndefined();
				authStorage.keys.setRuntime(OPENROUTER_LUNA_PRO.provider, `${OPENROUTER_LUNA_PRO.provider}-test-key`);
				expect(modelRegistry.hasConfiguredAuth(other)).toBe(true);
				stubUsageReads({});
				const requestedModels: string[] = [];
				const run = startSession(
					createRefusalAgent(refusing, requestedModels, [refusing]),
					walkSettings(refusing, {
						"retry.maxRetries": 1,
						"retry.fallbackChains": chainOf(other, NEXT_FALLBACK),
					}),
				);

				await runTurn(run.session, "Recover from the refusal");

				expect(requestedModels).toEqual([
					formatModelString(refusing),
					formatModelString(refusing),
					formatModelString(NEXT_FALLBACK),
				]);
				expect(run.fallbacks).toEqual([formatModelString(NEXT_FALLBACK)]);
				expect(modelOf(run.session)).toBe(formatModelString(NEXT_FALLBACK));
				expect(lastAssistant(run.session).stopReason).toBe("stop");
			});
		}

		it("passes over the model that served a refused row's request, to the model after it", async () => {
			// OpenAI served the refused request of gpt-5.6-luna-pro with gpt-5.6-luna.
			expect(LUNA_PRO.requestModelId).toBe(LUNA.id);
			expect(modelRegistry.hasConfiguredAuth(LUNA)).toBe(true);
			stubUsageReads({});
			const requestedModels: string[] = [];
			const run = startSession(
				createRefusalAgent(LUNA_PRO, requestedModels, [LUNA_PRO]),
				walkSettings(LUNA_PRO, { "retry.maxRetries": 1, "retry.fallbackChains": chainOf(LUNA, NEXT_FALLBACK) }),
			);

			await runTurn(run.session, "Recover from the refusal");

			expect(requestedModels).toEqual([
				formatModelString(LUNA_PRO),
				formatModelString(LUNA_PRO),
				formatModelString(NEXT_FALLBACK),
			]);
			expect(run.fallbacks).toEqual([formatModelString(NEXT_FALLBACK)]);
			expect(modelOf(run.session)).toBe(formatModelString(NEXT_FALLBACK));
			expect(lastAssistant(run.session).stopReason).toBe("stop");
		});

		const CODEX_5_1 = bundled("openai", "gpt-5.1-codex");
		const CODEX_5_1_MAX = bundled("openai", "gpt-5.1-codex-max");

		for (const [refusing, product] of [
			[CODEX_5_1_MAX, CODEX_5_1],
			[CODEX_5_1, CODEX_5_1_MAX],
		] as const) {
			it(`steps a refusal of ${refusing.id} to ${product.id}, another product`, async () => {
				// The catalog's logical id of GPT-5.1 Codex Max is gpt-5.1-codex, but
				// the two are different products, so a refusal of one does not pass
				// over the other.
				stubUsageReads({});
				const requestedModels: string[] = [];
				const run = startSession(
					createRefusalAgent(refusing, requestedModels, [refusing]),
					walkSettings(refusing, { "retry.maxRetries": 1, "retry.fallbackChains": chainOf(product) }),
				);

				await runTurn(run.session, "Recover from the refusal");

				expect(requestedModels).toEqual([
					formatModelString(refusing),
					formatModelString(refusing),
					formatModelString(product),
				]);
				expect(run.fallbacks).toEqual([formatModelString(product)]);
				expect(modelOf(run.session)).toBe(formatModelString(product));
				expect(lastAssistant(run.session).stopReason).toBe("stop");
			});
		}
	});
});
