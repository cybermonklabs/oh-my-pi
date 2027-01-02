import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type AuthStorage, type Context, type SimpleStreamOptions, streamSimple } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { setRuntimeProviderRule } from "@oh-my-pi/pi-catalog/compat/cascade";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { ModelRegistry, type ProviderConfigInput } from "../../src/config/model-registry";
import { authService, prewarmModelRegistryMirror } from "../../src/thread/services/auth";
import { type FetchSeen, scriptedFetch } from "../fixtures/model-registry-mirror-fetch";
import type { MirrorProbe, RosterAnswers, StreamRecord } from "../fixtures/model-registry-mirror-worker";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { type ServiceWorker, startServiceWorker } from "../helpers/service-worker";

const PROVIDER = "unit-runtime-mirror";
const SOURCE = "unit-runtime-mirror-extension";
const DYNAMIC_PROVIDER = "unit-dynamic-mirror";
const DYNAMIC_SOURCE = "unit-dynamic-mirror-extension";

type ModelDefinition = NonNullable<ProviderConfigInput["models"]>[number];

function modelDefinition(id: string): ModelDefinition {
	return {
		id,
		name: `Model ${id}`,
		reasoning: false,
		input: ["text"],
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 64_000,
		maxTokens: 4_096,
	};
}

/** Main-thread record of what the custom stream saw. */
interface StreamCalls {
	apiKeys: (string | undefined)[];
	aborted: boolean;
	/** `context.tools` of each request, when recorded. */
	tools?: Context["tools"][];
}

/** `fetch-*` models request this host's `/ok`, `/hold` or `/fail` through the stream's `fetch` option. */
const FETCH_PATHS: Record<string, string> = { "fetch-model": "/ok", "fetch-hold": "/hold", "fetch-fail": "/fail" };

/**
 * A custom `streamSimple` that exists only on the main thread: "hel" + "lo" then done;
 * `hold-model` waits for abort after "hel"; `throw-model` throws before streaming;
 * `fetch-*` models stream the response of a request made with `options.fetch`
 * (status line, then each body chunk), reporting a failure as `<error name>: <message>`.
 */
function mainOnlyStream(calls: StreamCalls): NonNullable<ProviderConfigInput["streamSimple"]> {
	return (model, context, options?: SimpleStreamOptions) => {
		if (model.id === "throw-model") throw new Error("scripted main-thread failure");
		calls.apiKeys.push(typeof options?.apiKey === "string" ? options.apiKey : undefined);
		calls.tools?.push(context.tools);
		const stream = new AssistantMessageEventStream();
		const message = (text: string, stopReason: "stop" | "aborted" | "error", errorMessage?: string) => ({
			role: "assistant" as const,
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
			timestamp: 0,
			content: [{ type: "text" as const, text }],
			stopReason,
			errorMessage,
		});
		const fetchPath = FETCH_PATHS[model.id];
		if (fetchPath) {
			const fetchImpl = options?.fetch;
			if (!fetchImpl) throw new Error(`${model.id} needs a fetch override`);
			void (async () => {
				stream.push({ type: "start", partial: message("", "stop") });
				let text = "";
				const delta = (chunk: string): void => {
					text += chunk;
					stream.push({ type: "text_delta", contentIndex: 0, delta: chunk, partial: message(text, "stop") });
				};
				try {
					const response = await fetchImpl(`https://fetch.example.invalid${fetchPath}`, {
						method: "POST",
						headers: { "x-probe": "from-provider" },
						body: "provider-payload",
						signal: options?.signal,
					});
					delta(`${response.status} ${response.statusText} ${response.headers.get("x-reply")};`);
					const body = response.body;
					if (!body) throw new Error("response has no body");
					const reader = body.getReader();
					const decoder = new TextDecoder();
					for (;;) {
						const { done, value } = await reader.read();
						if (done) break;
						delta(decoder.decode(value));
					}
					stream.push({ type: "done", reason: "stop", message: message(text, "stop") });
				} catch (error) {
					const name = error instanceof Error ? error.name : typeof error;
					const failure = `${name}: ${error instanceof Error ? error.message : String(error)}`;
					const aborted = options?.signal?.aborted === true;
					stream.push({
						type: "error",
						reason: aborted ? "aborted" : "error",
						error: message(text, aborted ? "aborted" : "error", failure),
					});
				}
			})();
			return stream;
		}
		void (async () => {
			stream.push({ type: "start", partial: message("", "stop") });
			await Promise.resolve();
			stream.push({ type: "text_delta", contentIndex: 0, delta: "hel", partial: message("hel", "stop") });
			if (model.id === "hold-model") {
				const signal = options?.signal;
				if (!signal) throw new Error("hold-model needs an abort signal");
				const { promise, resolve } = Promise.withResolvers<void>();
				if (signal.aborted) resolve();
				else signal.addEventListener("abort", () => resolve(), { once: true });
				await promise;
				calls.aborted = true;
				stream.push({ type: "error", reason: "aborted", error: message("hel", "aborted") });
				return;
			}
			await Promise.resolve();
			stream.push({ type: "text_delta", contentIndex: 0, delta: "lo", partial: message("hello", "stop") });
			stream.push({ type: "done", reason: "stop", message: message("hello", "stop") });
		})();
		return stream;
	};
}

function runtimeConfig(calls: StreamCalls): ProviderConfigInput {
	return {
		baseUrl: "https://unit-runtime-mirror.example.invalid/v1",
		api: "unit-runtime-mirror-api",
		apiKey: "runtime-literal-key",
		headers: { "x-runtime": "mirror" },
		streamSimple: mainOnlyStream(calls),
		models: [
			modelDefinition("runtime-model"),
			modelDefinition("hold-model"),
			modelDefinition("throw-model"),
			...Object.keys(FETCH_PATHS).map(modelDefinition),
		],
	};
}

describe("worker model registry mirror", () => {
	let dir = "";
	let authStorage: AuthStorage;
	let registry: ModelRegistry;
	let fixture: ServiceWorker<MirrorProbe>;
	let probe: MirrorProbe;

	beforeEach(async () => {
		dir = path.join(os.tmpdir(), `omp-registry-mirror-${Snowflake.next()}`);
		fs.mkdirSync(dir, { recursive: true });
		authStorage = createInMemoryAuthStorage();
		const modelsPath = path.join(dir, "models.yml");
		fs.writeFileSync(modelsPath, "providers: {}\n");
		registry = new ModelRegistry(authStorage, modelsPath, { cacheDbPath: path.join(dir, "models.db") });
		fixture = await startServiceWorker<MirrorProbe>(
			new URL("../fixtures/model-registry-mirror-worker.ts", import.meta.url),
			[authService],
		);
		probe = fixture.probe;
	});

	afterEach(async () => {
		await fixture.stop();
		registry.clearSourceRegistrations([SOURCE, DYNAMIC_SOURCE]);
		authStorage.close();
		removeSyncWithRetries(dir);
	});

	it("answers the model-switch auth pre-flight for a provider keyed on main", async () => {
		authStorage.keys.setRuntime("openai", "sk-main-runtime");
		expect(registry.hasConfiguredAuth(registry.find("openai", "gpt-4o-mini")!)).toBe(true);

		expect(await probe.hasConfiguredAuth(registry, "openai", "gpt-4o-mini")).toBe(true);
		expect(await probe.hasConfiguredAuth(registry, "openai", "gpt-4o-mini")).toBe(true);
	});

	/** Main batches changes per microtask; let that flush post them ahead of the next probe call. */
	async function flushToMirrors(): Promise<void> {
		await Promise.resolve();
	}

	/** Builds the worker mirror first, then registers the main-only runtime provider and flushes it across. */
	async function registerRuntimeAfterMirror(
		calls: StreamCalls = { apiKeys: [], aborted: false },
	): Promise<StreamCalls> {
		expect(await probe.providerModels(registry, PROVIDER)).toBe("[]");
		registry.registerProvider(PROVIDER, runtimeConfig(calls), SOURCE);
		await flushToMirrors();
		return calls;
	}

	it("re-runs a worker-cached `!command` header after main's credential refresh", async () => {
		const tokenFile = path.join(dir, "header-token.txt");
		fs.writeFileSync(tokenFile, "stale-header");
		fs.writeFileSync(
			path.join(dir, "models.yml"),
			JSON.stringify({
				providers: {
					"command-header-proxy": {
						baseUrl: "https://command-header-proxy.example.invalid/v1",
						api: "openai-completions",
						apiKey: "literal-key",
						headers: { "x-token": `!cat ${JSON.stringify(tokenFile)}` },
						models: [{ id: "command-header-model", name: "Command Header Model" }],
					},
				},
			}),
		);
		await registry.refresh("offline");
		await flushToMirrors();
		const workerHeader = async (): Promise<string | undefined> =>
			(await probe.resolveHeaders(registry, "command-header-proxy", "command-header-model"))?.["x-token"];
		expect(await workerHeader()).toBe("stale-header");

		fs.writeFileSync(tokenFile, "fresh-header");
		expect(await workerHeader()).toBe("stale-header");

		await registry.refresh("offline", { refreshCommandCredentials: true });
		await flushToMirrors();
		expect(await workerHeader()).toBe("fresh-header");
	});

	function mainProviderModels(provider: string): string {
		return JSON.stringify(registry.getAll("all").filter(model => model.provider === provider));
	}

	/** The fixture's `stream` probe, run in-process on main against main's registry. */
	async function streamOnMain(id: string, abortAfterDeltas?: number, withFetch?: boolean): Promise<StreamRecord> {
		const model = registry.find(PROVIDER, id);
		if (!model) throw new Error(`main has no ${PROVIDER}/${id}`);
		const controller = new AbortController();
		const fetched: FetchSeen[] = [];
		const stream = streamSimple(
			model,
			{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
			{
				apiKey: "worker-request-key",
				signal: controller.signal,
				fetch: withFetch ? scriptedFetch(fetched) : undefined,
			},
		);
		const events: string[] = [];
		let deltas = 0;
		for await (const event of stream) {
			events.push(event.type === "text_delta" ? `text_delta:${event.delta}` : event.type);
			if (event.type === "text_delta" && ++deltas === abortAfterDeltas) controller.abort();
		}
		const result = await stream.result();
		const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("");
		return { events, stopReason: result.stopReason, text, errorMessage: result.errorMessage, fetched };
	}

	it("mirrors a provider main registers after the mirror was built, with identical models and its runtime key", async () => {
		await registerRuntimeAfterMirror();

		const mirrored = await probe.providerModels(registry, PROVIDER);
		expect(JSON.parse(mirrored)).toHaveLength(6);
		expect(mirrored).toBe(mainProviderModels(PROVIDER));
		expect(await probe.find(registry, PROVIDER, "runtime-model")).toBe(
			JSON.stringify(registry.find(PROVIDER, "runtime-model")),
		);
		expect(await probe.available(registry, PROVIDER, "runtime-model")).toBe(true);
		expect(await probe.apiKey(registry, PROVIDER)).toBe("runtime-literal-key");
	});

	it("streams a custom API defined only on main from the worker, including abort and failure", async () => {
		const calls = await registerRuntimeAfterMirror();

		const inProcess = await streamOnMain("runtime-model");
		expect(inProcess).toMatchObject({ stopReason: "stop", text: "hello" });
		expect(inProcess.events).toContain("text_delta:lo");
		const fromWorker = await probe.stream(registry, PROVIDER, "runtime-model");
		expect(fromWorker).toEqual(inProcess);
		// Both requests ran the main thread's stream function.
		expect(calls.apiKeys).toEqual(["worker-request-key", "worker-request-key"]);

		const abortedInProcess = await streamOnMain("hold-model", 1);
		expect(abortedInProcess).toMatchObject({ stopReason: "aborted", text: "hel" });
		calls.aborted = false;
		expect(await probe.stream(registry, PROVIDER, "hold-model", 1)).toEqual(abortedInProcess);
		expect(calls.aborted).toBe(true);

		const failureMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
		const failure = await streamOnMain("throw-model").then(() => "resolved", failureMessage);
		expect(failure).toContain("scripted main-thread failure");
		// Settled by hand: `expect(…).rejects` waits without servicing the worker's messages.
		const workerFailure = await probe
			.stream(registry, PROVIDER, "throw-model")
			.then(() => "resolved", failureMessage);
		expect(workerFailure).toBe(failure);
	});

	it("streams a worker request whose tools carry class instances, handing main only their tool definitions", async () => {
		const calls = await registerRuntimeAfterMirror({ apiKeys: [], aborted: false, tools: [] });

		expect(await probe.streamWithTools(registry, PROVIDER, "runtime-model")).toMatchObject({
			stopReason: "stop",
			text: "hello",
		});
		// Main receives declaration fields only: no `session`, `label` or other live tool state.
		const sentKeys = calls.tools?.map(tools =>
			tools?.map(tool =>
				Object.entries(tool)
					.filter(([, value]) => value !== undefined)
					.map(([key]) => key)
					.sort(),
			),
		);
		expect(sentKeys).toEqual([[["description", "name", "parameters"]]]);
	});

	it("runs the worker's fetch override for a main-side custom API, streaming the response body back", async () => {
		await registerRuntimeAfterMirror();
		const request: FetchSeen = {
			url: "https://fetch.example.invalid/ok",
			method: "POST",
			probeHeader: "from-provider",
			body: "provider-payload",
		};

		const inProcess = await streamOnMain("fetch-model", undefined, true);
		expect(inProcess).toMatchObject({ stopReason: "stop", text: "201 Created from-fetch;chunk-1;chunk-2;" });
		expect(inProcess.fetched).toEqual([request]);
		// The request reached the worker's own fetch, and its streamed response came back in order.
		expect(await probe.stream(registry, PROVIDER, "fetch-model", undefined, true)).toEqual(inProcess);

		const failedInProcess = await streamOnMain("fetch-fail", undefined, true);
		expect(failedInProcess).toMatchObject({
			stopReason: "error",
			errorMessage: "TypeError: scripted network failure",
		});
		expect(await probe.stream(registry, PROVIDER, "fetch-fail", undefined, true)).toEqual(failedInProcess);

		// Abort after the first body chunk: the worker's body fails with the abort reason mid-stream.
		const abortedInProcess = await streamOnMain("fetch-hold", 2, true);
		expect(abortedInProcess).toMatchObject({ stopReason: "aborted", text: "201 Created from-fetch;chunk-1;" });
		expect(abortedInProcess.errorMessage).toStartWith("AbortError: ");
		expect(await probe.stream(registry, PROVIDER, "fetch-hold", 2, true)).toEqual(abortedInProcess);
	});

	it("adopts main's in-memory discovery results, including refreshes the worker asks main for", async () => {
		expect(await probe.providerModels(registry, DYNAMIC_PROVIDER)).toBe("[]");
		let fetches = 0;
		registry.registerProvider(
			DYNAMIC_PROVIDER,
			{
				baseUrl: "https://unit-dynamic-mirror.example.invalid/v1",
				api: "openai-completions",
				apiKey: "dynamic-literal-key",
				fetchDynamicModels: async () => {
					fetches++;
					return fetches === 1 ? [modelDefinition("dyn-a")] : [modelDefinition("dyn-a"), modelDefinition("dyn-b")];
				},
			},
			DYNAMIC_SOURCE,
		);
		await registry.refreshRuntimeProviders("online");
		await flushToMirrors();

		const first = await probe.providerModels(registry, DYNAMIC_PROVIDER);
		expect(JSON.parse(first)).toHaveLength(1);
		expect(first).toBe(mainProviderModels(DYNAMIC_PROVIDER));

		// The refresh runs on main; its result reaches the mirror before the call resolves.
		await probe.refreshRuntimeProviders(registry);
		expect(fetches).toBe(2);
		const second = await probe.providerModels(registry, DYNAMIC_PROVIDER);
		expect(JSON.parse(second)).toHaveLength(2);
		expect(second).toBe(mainProviderModels(DYNAMIC_PROVIDER));
	});

	it("makes only the requested credential-scoped roster visible on a worker mirror", async () => {
		const id = "worker-cache-only";
		for (const [provider, baseUrl] of [
			["opencode-go", "https://opencode.ai/zen/go/v1"],
			["opencode-zen", "https://opencode.ai/zen/v1"],
		]) {
			const apiKey = `fixture-${provider}`;
			authStorage.keys.setRuntime(provider, apiKey);
			const model = buildModel({ ...modelDefinition(id), provider, baseUrl, api: "openai-responses" });
			const namespace = resolveModelCacheProviderId(provider, { apiKey });
			writeModelCache(namespace, Date.now(), [model], true, "", path.join(dir, "models.db"));
		}

		await probe.hydrateCredentialScopedModelCaches(registry, []);
		expect(await probe.available(registry, "opencode-go", id)).toBe(false);
		await probe.hydrateCredentialScopedModelCaches(registry, ["OpenCode-Go"]);
		expect(await probe.available(registry, "opencode-go", id)).toBe(true);
		expect(await probe.available(registry, "opencode-zen", id)).toBe(false);
		await probe.hydrateCredentialScopedModelCaches(registry);
		expect(await probe.available(registry, "opencode-zen", id)).toBe(true);
	});

	// A key change on main moves a credential-named provider to the list its new key names, also on a worker: before
	// the new key's list is read the worker offers none of the old key's models, and once main hydrates it the worker
	// offers what main offers. A worker started after the change answers the same. If this regresses, a worker keeps
	// offering the old key's models, or a late worker adopts them from main's replay.
	it("follows main's key change of a credential-named provider, also in a worker started after it", async () => {
		const provider = "opencode-go";
		const keys = ["worker-key-one", "worker-key-two"];
		const ids = keys.map(key => `${key}-listed`);
		for (const [index, apiKey] of keys.entries()) {
			const model = buildModel({
				...modelDefinition(ids[index]),
				provider,
				baseUrl: "https://opencode.ai/zen/go/v1",
				api: "openai-responses",
			});
			writeModelCache(
				resolveModelCacheProviderId(provider, { apiKey }),
				Date.now(),
				[model],
				true,
				"",
				path.join(dir, "models.db"),
			);
		}
		const fresh = () =>
			new ModelRegistry(authStorage, path.join(dir, "models.yml"), { cacheDbPath: path.join(dir, "models.db") });
		authStorage.keys.setRuntime(provider, keys[0]);
		await probe.hydrateCredentialScopedModelCaches(registry, [provider]);
		// Control: the first key's list, on main and on the worker.
		expect(rosterAnswers(registry, provider, ids).found).toEqual([ids[0], undefined]);
		expect(await probe.rosterAnswers(registry, provider, ids)).toEqual(rosterAnswers(registry, provider, ids));
		authStorage.keys.setRuntime(provider, keys[1]);
		await flushToMirrors();
		// Oracle: a registry built with the second key, before and after its hydration.
		const before = fresh();
		const unread = rosterAnswers(before, provider, ids);
		await before.hydrateCredentialScopedModelCaches(new Set([provider]));
		const read = rosterAnswers(before, provider, ids);
		before.dispose();
		expect({ unread: unread.found, read: read.found }).toEqual({
			unread: [undefined, undefined],
			read: [undefined, ids[1]],
		});
		expect({
			main: rosterAnswers(registry, provider, ids),
			worker: await probe.rosterAnswers(registry, provider, ids),
		}).toEqual({ main: unread, worker: unread });
		await probe.hydrateCredentialScopedModelCaches(registry, [provider]);
		expect({
			main: rosterAnswers(registry, provider, ids),
			worker: await probe.rosterAnswers(registry, provider, ids),
		}).toEqual({ main: read, worker: read });
		const late = await startServiceWorker<MirrorProbe>(
			new URL("../fixtures/model-registry-mirror-worker.ts", import.meta.url),
			[authService],
		);
		try {
			expect(await late.probe.rosterAnswers(registry, provider, ids)).toEqual(read);
		} finally {
			await late.stop();
		}
	}, 120_000);

	/** What `registry` offers of `provider`, as the fixture's `rosterAnswers` reads it on a mirror. */
	function rosterAnswers(registry: ModelRegistry, provider: string, ids: readonly string[]): RosterAnswers {
		const ofProvider = (models: readonly { provider: string; id: string }[]) =>
			models.filter(model => model.provider === provider).map(model => model.id);
		return {
			available: ofProvider(registry.getAvailable()),
			direct: ofProvider(registry.getAvailableForProviders(new Set([provider]))),
			found: ids.map(id => registry.find(provider, id)?.id),
		};
	}

	// A worker has its own copy of the process-wide catalog rules, which a rule changed only on main never reaches. An
	// endpoint-hosts rule that makes a gateway the provider's own endpoint moves the provider off the gateway's roster.
	// Once main's registry follows that rule, after main's next pass, and again once the rule is removed, the worker
	// must list and find what main and a registry built there then offer: it reads the roster its owner reads. An
	// extension's own roster stays. If this regresses, the worker keeps the gateway's roster or never takes it back,
	// reads the wrong stored list, or drops the rows of main's pass at the provider's own endpoint.
	it.each([
		["an online pass listed the gateway's roster", "online", "before rule"],
		["the gateway's roster came from an earlier session's stored list", "stored", "before rule"],
		["the worker subscribes after the rule, before main reads", "online", "after rule"],
		["the rule changes while main's online pass asks the gateway", "during pass", "before rule"],
	] as const)(
		"a worker mirror reads the roster main reads across an endpoint-hosts rule set only on main: %s",
		async (_title, roster, subscribe) => {
			const provider = "anthropic";
			const listed = "claude-sonnet-4-5";
			const gatewayOnly = "claude-gateway-only-worker";
			const stored = "claude-stored-own-endpoint";
			const gateway = "https://worker-gateway.example.invalid/v1";
			const ids = [listed, gatewayOnly, stored];
			const cacheDbPath = path.join(dir, "models.db");
			const rule = () => setRuntimeProviderRule(provider, { "endpoint-hosts": [new URL(gateway).hostname] });
			/** Set for the one pass during whose request to the gateway the rule changes. */
			let ruleInPass = false;
			const registries: ModelRegistry[] = [];
			/** A main-thread registry with the provider registered at the gateway. */
			const make = () => {
				const made = new ModelRegistry(authStorage, path.join(dir, "models.yml"), {
					cacheDbPath,
					fetch: async input => {
						if (!String(input).startsWith(`${gateway}/models`)) return new Response("", { status: 404 });
						// Main's pass is asking the gateway when the rule changes; the pass lands after.
						if (ruleInPass) {
							ruleInPass = false;
							rule();
						}
						return Response.json({ data: [{ id: listed }, { id: gatewayOnly }], has_more: false });
					},
				});
				registries.push(made);
				made.registerProvider(provider, { api: "anthropic-messages", baseUrl: gateway, apiKey: "key" });
				return made;
			};
			writeModelCache(
				resolveModelCacheProviderId(provider),
				Date.now(),
				[{ ...getBundledModel(provider, listed), id: stored, name: "Stored row" }],
				false,
				"",
				cacheDbPath,
			);
			try {
				if (roster === "stored") {
					// An earlier session's online pass stored the gateway's roster; this one reads it and asks nothing.
					const earlier = make();
					await earlier.refreshProvider(provider, "online");
					earlier.dispose();
				}
				const owner = make();
				owner.registerProvider(
					DYNAMIC_PROVIDER,
					{
						baseUrl: "https://unit-dynamic-mirror.example.invalid/v1",
						api: "openai-completions",
						apiKey: "dynamic-literal-key",
						fetchDynamicModels: async () => [modelDefinition("dyn-roster")],
					},
					DYNAMIC_SOURCE,
				);
				await owner.refreshRuntimeProviders("online");
				const extension = async () => {
					const onMain = rosterAnswers(owner, DYNAMIC_PROVIDER, ["dyn-roster"]);
					expect(onMain.found).toEqual(["dyn-roster"]);
					expect(await probe.rosterAnswers(owner, DYNAMIC_PROVIDER, ["dyn-roster"])).toEqual(onMain);
				};
				if (subscribe === "before rule") await probe.rosterAnswers(owner, provider, ids);
				ruleInPass = roster === "during pass";
				if (roster !== "stored") await owner.refreshProvider(provider, "online");
				expect(ruleInPass).toBe(false);
				await flushToMirrors();
				if (roster !== "during pass") {
					// Before the rule the gateway's roster applies on the worker as on main.
					const gatewayRoster = rosterAnswers(owner, provider, ids);
					expect(gatewayRoster.found).toEqual([listed, gatewayOnly, undefined]);
					if (subscribe === "before rule") {
						expect(await probe.rosterAnswers(owner, provider, ids)).toEqual(gatewayRoster);
					}
					rule();
				}
				// Oracle: a main-thread registry built from the same inputs after the rule.
				const expected = rosterAnswers(make(), provider, ids);
				expect(expected.found).toEqual([listed, undefined, stored]);
				if (subscribe === "after rule" || roster === "during pass") {
					// Main followed the rule before any read of its own: as the worker subscribed, or as the pass landed.
					expect(await probe.rosterAnswers(owner, provider, ids)).toEqual(expected);
				}
				const ownerAnswers = rosterAnswers(owner, provider, ids);
				await flushToMirrors();
				expect({ main: ownerAnswers, worker: await probe.rosterAnswers(owner, provider, ids) }).toEqual({
					main: expected,
					worker: expected,
				});
				await extension();
				// Main's next pass asks the gateway, now the provider's own endpoint, and replaces the provider's own
				// stored list. The worker must read that pass's rows, authority and mark as main and a registry built
				// after it do.
				await owner.refreshProvider(provider, "online");
				const afterPass = rosterAnswers(make(), provider, ids);
				expect(afterPass.found.slice(0, 2)).toEqual([listed, gatewayOnly]);
				const ownerAfterPass = rosterAnswers(owner, provider, ids);
				await flushToMirrors();
				expect({ main: ownerAfterPass, worker: await probe.rosterAnswers(owner, provider, ids) }).toEqual({
					main: afterPass,
					worker: afterPass,
				});

				setRuntimeProviderRule(provider, undefined);
				const restored = rosterAnswers(make(), provider, ids);
				// Without the rule the gateway's stored roster applies again. In the row whose rule changes during main's
				// pass, that pass stored the gateway's list before main's registry read the rule at the pass's landing.
				expect(restored.found).toEqual([listed, gatewayOnly, undefined]);
				const ownerRestored = rosterAnswers(owner, provider, ids);
				await flushToMirrors();
				expect({ main: ownerRestored, worker: await probe.rosterAnswers(owner, provider, ids) }).toEqual({
					main: restored,
					worker: restored,
				});
				await extension();
			} finally {
				setRuntimeProviderRule(provider, undefined);
				for (const made of registries) made.dispose();
			}
		},
		120_000,
	);

	// A rule a registration sets reaches a worker with that registration, but main can drop it alone: another registry
	// that unregisters the provider drops its rule in main's copy of the rules only. Once main's registry follows that,
	// the worker must take back the gateway's roster though its own copy still holds the rule. If this regresses, the
	// worker keeps offering the provider's own catalog while main offers the gateway's roster.
	it("takes back the gateway's roster on a worker when main alone drops a rule a registration set", async () => {
		const provider = "anthropic";
		const listed = "claude-sonnet-4-5";
		const gatewayOnly = "claude-gateway-only-worker-drop";
		const gateway = "https://worker-drop-gateway.example.invalid/v1";
		const ids = [listed, gatewayOnly];
		const cacheDbPath = path.join(dir, "models.db");
		const registries: ModelRegistry[] = [];
		/** A main-thread registry with the provider registered at the gateway, with `rules` when given. */
		const make = (rules?: Readonly<Record<string, unknown>>) => {
			const made = new ModelRegistry(authStorage, path.join(dir, "models.yml"), {
				cacheDbPath,
				fetch: async input =>
					String(input).startsWith(`${gateway}/models`)
						? Response.json({ data: [{ id: listed }, { id: gatewayOnly }], has_more: false })
						: new Response("", { status: 404 }),
			});
			registries.push(made);
			made.registerProvider(provider, {
				api: "anthropic-messages",
				baseUrl: gateway,
				apiKey: "key",
				...(rules ? { rules } : {}),
			});
			return made;
		};
		try {
			// An earlier session stored the gateway's roster while the gateway was not the provider's own endpoint.
			const earlier = make();
			await earlier.refreshProvider(provider, "online");
			earlier.dispose();
			const owner = make({ "endpoint-hosts": [new URL(gateway).hostname] });
			const withRule = rosterAnswers(owner, provider, ids);
			expect(withRule.found).toEqual([listed, undefined]);
			expect(await probe.rosterAnswers(owner, provider, ids)).toEqual(withRule);

			setRuntimeProviderRule(provider, undefined);
			// Oracle: a main-thread registry built after the rule was dropped, registered without it.
			const expected = rosterAnswers(make(), provider, ids);
			expect(expected.found).toEqual([listed, gatewayOnly]);
			const ownerAnswers = rosterAnswers(owner, provider, ids);
			await flushToMirrors();
			expect({ main: ownerAnswers, worker: await probe.rosterAnswers(owner, provider, ids) }).toEqual({
				main: expected,
				worker: expected,
			});
		} finally {
			setRuntimeProviderRule(provider, undefined);
			for (const made of registries) made.dispose();
		}
	});

	// A registration that moves a provider to another redirected endpoint reads the roster stored there, and removing
	// the registration offers the provider's catalog again (`#moveRoster`). A worker replays both changes and must then
	// list and find what main and a registry built with the new inputs offer. If this regresses, the worker offers the
	// provider's bundled catalog where the second endpoint's stored roster applies, or keeps a roster it left.
	it("reads the roster stored where a registration moves a provider, and its catalog once removed", async () => {
		const provider = "anthropic";
		const first = "https://worker-move-first.example.invalid/v1";
		const second = "https://worker-move-second.example.invalid/v1";
		const ids = ["claude-listed-at-worker-first", "claude-listed-at-worker-second"];
		const cacheDbPath = path.join(dir, "models.db");
		const seen: string[] = [];
		const registries: ModelRegistry[] = [];
		/** A main-thread registry, with the provider registered at `baseUrl` when given. */
		const make = (baseUrl?: string) => {
			const made = new ModelRegistry(authStorage, path.join(dir, "models.yml"), {
				cacheDbPath,
				fetch: async input => {
					const url = String(input);
					const id = url.startsWith(`${first}/models`)
						? ids[0]
						: url.startsWith(`${second}/models`)
							? ids[1]
							: undefined;
					if (!id) return new Response("", { status: 404 });
					seen.push(id);
					return Response.json({ data: [{ id }], has_more: false });
				},
			});
			registries.push(made);
			if (baseUrl) made.registerProvider(provider, { api: "anthropic-messages", baseUrl, apiKey: "key" }, SOURCE);
			return made;
		};
		try {
			// Earlier sessions' online passes stored each endpoint's roster.
			for (const baseUrl of [second, first]) {
				const earlier = make(baseUrl);
				await earlier.refreshProvider(provider, "online");
				earlier.dispose();
			}
			const owner = make(first);
			const atFirst = rosterAnswers(owner, provider, ids);
			expect(atFirst.found).toEqual([ids[0], undefined]);
			expect(await probe.rosterAnswers(owner, provider, ids)).toEqual(atFirst);

			owner.registerProvider(provider, { api: "anthropic-messages", baseUrl: second, apiKey: "key" }, SOURCE);
			// Oracle: a main-thread registry registered at the second endpoint.
			const atSecond = rosterAnswers(make(second), provider, ids);
			expect(atSecond.found).toEqual([undefined, ids[1]]);
			const ownerAtSecond = rosterAnswers(owner, provider, ids);
			await flushToMirrors();
			expect({ main: ownerAtSecond, worker: await probe.rosterAnswers(owner, provider, ids) }).toEqual({
				main: atSecond,
				worker: atSecond,
			});

			owner.unregisterProvider(provider);
			// Oracle: a main-thread registry without the registration.
			const removed = rosterAnswers(make(), provider, ids);
			expect(removed.found).toEqual([undefined, undefined]);
			const ownerRemoved = rosterAnswers(owner, provider, ids);
			await flushToMirrors();
			expect({ main: ownerRemoved, worker: await probe.rosterAnswers(owner, provider, ids) }).toEqual({
				main: removed,
				worker: removed,
			});
			expect(seen).toEqual([ids[1], ids[0]]);
		} finally {
			for (const made of registries) made.dispose();
		}
	}, 120_000);

	// A registration that gives a provider's roster a new name at the same redirected endpoint moves it (`#moveRoster`),
	// and one that keeps the name keeps the roster. A worker replays each registration and must then list and find what
	// main and a registry built with the same registrations offer, with no list request. If this regresses, the worker
	// or main keeps the gateway's roster under the name of the extension fetcher that took it over, or the fetcher's
	// roster once another source gives the endpoint its list back.
	it("moves a roster that a registration renames at the same endpoint, and keeps one it does not rename", async () => {
		const provider = "anthropic";
		const gateway = "https://worker-same-endpoint.example.invalid/v1";
		const ids = ["claude-gateway-only-worker-same-endpoint", "claude-fetcher-only-worker-same-endpoint"];
		const otherSource = `${SOURCE}-other`;
		const cacheDbPath = path.join(dir, "models.db");
		let requests = 0;
		let fetches = 0;
		const registries: ModelRegistry[] = [];
		const make = () => {
			const made = new ModelRegistry(authStorage, path.join(dir, "models.yml"), {
				cacheDbPath,
				fetch: async input => {
					if (!String(input).startsWith(`${gateway}/models`)) return new Response("", { status: 404 });
					requests++;
					return Response.json({ data: [{ id: ids[0] }], has_more: false });
				},
			});
			registries.push(made);
			return made;
		};
		const atGateway = (registry: ModelRegistry, sourceId = SOURCE) =>
			registry.registerProvider(provider, { api: "anthropic-messages", baseUrl: gateway, apiKey: "key" }, sourceId);
		const fetcher = (registry: ModelRegistry) =>
			registry.registerProvider(
				provider,
				{
					api: "anthropic-messages",
					fetchDynamicModels: async () => {
						fetches++;
						return [modelDefinition(ids[1])];
					},
				},
				SOURCE,
			);
		/** Each registration in turn, and what a registry built with the registrations up to it finds. */
		const steps: [string, (registry: ModelRegistry) => void, (string | undefined)[]][] = [
			["the gateway again", registry => atGateway(registry), [ids[0], undefined]],
			["the fetcher over the gateway", fetcher, [undefined, undefined]],
			["the gateway from another source", registry => atGateway(registry, otherSource), [ids[0], undefined]],
		];
		try {
			const owner = make();
			atGateway(owner);
			await owner.refreshProvider(provider, "online");
			const listed = rosterAnswers(owner, provider, ids);
			expect(listed.found).toEqual([ids[0], undefined]);
			expect(await probe.rosterAnswers(owner, provider, ids)).toEqual(listed);
			const done: ((registry: ModelRegistry) => void)[] = [registry => atGateway(registry)];
			for (const [title, register, found] of steps) {
				register(owner);
				done.push(register);
				// Oracle: a main-thread registry built with the same registrations.
				const fresh = make();
				for (const step of done) step(fresh);
				const expected = rosterAnswers(fresh, provider, ids);
				expect({ title, found: expected.found }).toEqual({ title, found });
				const ownerAnswers = rosterAnswers(owner, provider, ids);
				await flushToMirrors();
				expect({ title, main: ownerAnswers, worker: await probe.rosterAnswers(owner, provider, ids) }).toEqual({
					title,
					main: expected,
					worker: expected,
				});
			}
			// Only the first pass asked the gateway, and no registration ran the fetcher.
			expect({ requests, fetches }).toEqual({ requests: 1, fetches: 0 });
		} finally {
			for (const made of registries) made.dispose();
		}
	}, 120_000);

	// An extension's fetcher stores its list under a name its source, address and key give: a fetcher that rotates its
	// key at the vendor's address, or moves to another address of a provider whose lists follow the address, reads
	// another stored list. The worker replays the registration and must then list and find what main and a registry
	// built with it offer: none of the rows of the list the fetcher left. The same registration again keeps them. If
	// this regresses, the worker or main keeps offering the rows of a list the fetcher no longer reads.
	it.each([
		["the key rotated at the vendor's address", "anthropic", "rotate"],
		["the fetcher moved to another address", "coreweave", "move"],
	] as const)(
		"a worker drops the roster of a stored list its fetcher left: %s",
		async (_title, provider, change) => {
			const api = provider === "anthropic" ? "anthropic-messages" : "openai-completions";
			const first =
				provider === "anthropic" ? "https://api.anthropic.com" : "https://worker-fetcher-first.example.invalid/v1";
			const second = change === "move" ? "https://worker-fetcher-second.example.invalid/v1" : first;
			const secondKey = change === "rotate" ? "worker-fetcher-key-two" : "worker-fetcher-key-one";
			const ids = [`${provider}-worker-fetcher-old`];
			const registries: ModelRegistry[] = [];
			const make = () => {
				const made = new ModelRegistry(authStorage, path.join(dir, "models.yml"), {
					cacheDbPath: path.join(dir, "models.db"),
					fetch: async () => new Response("", { status: 404 }),
				});
				registries.push(made);
				return made;
			};
			const register = (registry: ModelRegistry, baseUrl: string, apiKey: string) =>
				registry.registerProvider(
					provider,
					{ api, baseUrl, apiKey, fetchDynamicModels: async () => [modelDefinition(ids[0])] },
					SOURCE,
				);
			try {
				const owner = make();
				register(owner, first, "worker-fetcher-key-one");
				await owner.refreshRuntimeProviders("online");
				const listed = rosterAnswers(owner, provider, ids);
				expect(listed.found).toEqual(ids);
				expect(await probe.rosterAnswers(owner, provider, ids)).toEqual(listed);
				// Control: the same registration again keeps the roster.
				register(owner, first, "worker-fetcher-key-one");
				await flushToMirrors();
				expect(await probe.rosterAnswers(owner, provider, ids)).toEqual(listed);
				register(owner, second, secondKey);
				// Oracle: a main-thread registry built with the new registration.
				const fresh = make();
				register(fresh, second, secondKey);
				const expected = rosterAnswers(fresh, provider, ids);
				expect(expected.found).toEqual([undefined]);
				const ownerAnswers = rosterAnswers(owner, provider, ids);
				await flushToMirrors();
				expect({ main: ownerAnswers, worker: await probe.rosterAnswers(owner, provider, ids) }).toEqual({
					main: expected,
					worker: expected,
				});
			} finally {
				for (const made of registries) made.dispose();
			}
		},
		120_000,
	);

	// A credential-named provider's roster is its extension fetcher's list while the fetcher is registered. When the
	// fetcher goes, by an unregister or by its source's registrations being cleared, its rows, state and authority go
	// with it (`#landedRosters`), and the worker must list and find what main and a registry built without the fetcher
	// offer. If this regresses, the fetcher's models stay offered on the worker after its extension is gone.
	it.each([
		["an unregister", "unregister"],
		["its source's registrations cleared", "clear"],
	] as const)(
		"a worker drops a credential-named provider's fetcher roster once the fetcher goes: %s",
		async (_title, remove) => {
			const provider = "opencode-go";
			const ids = ["opencode-go-worker-extension-only"];
			authStorage.keys.setRuntime(provider, "worker-opencode-go-key");
			const registries: ModelRegistry[] = [];
			const make = () => {
				const made = new ModelRegistry(authStorage, path.join(dir, "models.yml"), {
					cacheDbPath: path.join(dir, "models.db"),
					fetch: async () => new Response("", { status: 404 }),
				});
				registries.push(made);
				return made;
			};
			try {
				const owner = make();
				owner.registerProvider(
					provider,
					{ api: "openai-responses", fetchDynamicModels: async () => [modelDefinition(ids[0])] },
					SOURCE,
				);
				await owner.refreshRuntimeProviders("online");
				const listed = rosterAnswers(owner, provider, ids);
				expect(listed.found).toEqual(ids);
				expect(await probe.rosterAnswers(owner, provider, ids)).toEqual(listed);
				if (remove === "unregister") owner.unregisterProvider(provider);
				else owner.clearSourceRegistrations(SOURCE);
				// Oracle: a main-thread registry built without the fetcher.
				const expected = rosterAnswers(make(), provider, ids);
				expect(expected.found).toEqual([undefined]);
				expect(expected.available.length).toBeGreaterThan(0);
				const ownerAnswers = rosterAnswers(owner, provider, ids);
				await flushToMirrors();
				expect({ main: ownerAnswers, worker: await probe.rosterAnswers(owner, provider, ids) }).toEqual({
					main: expected,
					worker: expected,
				});
			} finally {
				for (const made of registries) made.dispose();
			}
		},
		120_000,
	);

	// A provider with no endpoint of its own keeps its stored list under a namespace its address names: coreweave's
	// follows the address. A registration, a models.json reload or an unregister that gives it another address moves
	// its roster (`#moveRoster`), as an extension's fetcher over the discovery of a provider never registered does, and
	// a pass still listing at the address the provider left lands nothing. A worker replays each change and must then
	// list and find what main and a registry built with the new inputs offer. If this regresses, the worker or main
	// keeps offering, or lands, the list of an address the provider left.
	it.each([
		["a registration, after the pass at the first address", "register", "landed"],
		["a registration, while the pass at the first address runs", "register", "running"],
		["a models.json reload, while the pass at the first address runs", "reload", "running"],
		["an unregister, while the pass at the registered address runs", "unregisterProvider", "running"],
		["an extension's fetcher over the discovery of a provider never registered", "fetcher", "landed"],
	] as const)(
		"moves a roster whose stored list a change gives another namespace: %s",
		async (_title, move, pass) => {
			const provider = "coreweave";
			const first = "https://worker-namespace-first.example.invalid/v1";
			const second = "https://worker-namespace-second.example.invalid/v1";
			const ids = ["coreweave-worker-first", "coreweave-worker-second", "coreweave-worker-fetcher"];
			const modelsPath = path.join(dir, `namespace-${move}-${pass}.json`);
			const cacheDbPath = path.join(dir, `namespace-${move}-${pass}.db`);
			const seen: string[] = [];
			const entered = Promise.withResolvers<void>();
			const held = Promise.withResolvers<void>();
			const registries: ModelRegistry[] = [];
			const make = () => {
				const made = new ModelRegistry(authStorage, modelsPath, {
					cacheDbPath,
					fetch: async input => {
						const url = String(input);
						const id = url.startsWith(`${first}/models`)
							? ids[0]
							: url.startsWith(`${second}/models`)
								? ids[1]
								: undefined;
						if (!id) return new Response("", { status: 404 });
						seen.push(id);
						entered.resolve();
						if (pass === "running") await held.promise;
						return Response.json({ data: [{ id }], has_more: false });
					},
				});
				registries.push(made);
				return made;
			};
			const register = (made: ModelRegistry, baseUrl: string) =>
				made.registerProvider(provider, { api: "openai-completions", baseUrl, apiKey: "key" }, SOURCE);
			const fetcher = (made: ModelRegistry) =>
				made.registerProvider(
					provider,
					{ api: "openai-completions", fetchDynamicModels: async () => [modelDefinition(ids[2])] },
					SOURCE,
				);
			let mtime = Math.floor(Date.now() / 1000);
			/** Points the provider at `baseUrl` in models.json, with a later mtime so a reload reads it. */
			const configure = (baseUrl: string) => {
				fs.writeFileSync(modelsPath, JSON.stringify({ providers: { [provider]: { baseUrl, apiKey: "key" } } }));
				mtime += 10;
				fs.utimesSync(modelsPath, mtime, mtime);
			};
			try {
				if (move === "reload" || move === "fetcher") configure(first);
				if (move === "unregisterProvider") configure(second);
				const owner = make();
				if (move === "register" || move === "unregisterProvider") register(owner, first);
				const listing = owner.refreshDiscoverableProviders([provider], "online");
				await Promise.race([entered.promise, listing]);
				expect(seen).toEqual([ids[0]]);
				if (pass === "landed") {
					await listing;
					const listed = rosterAnswers(owner, provider, ids);
					expect(listed.available).toEqual([ids[0]]);
					expect(await probe.rosterAnswers(owner, provider, ids)).toEqual(listed);
				} else {
					// The worker mirrors main before the change, while the pass still runs.
					expect(await probe.rosterAnswers(owner, provider, ids)).toEqual(rosterAnswers(owner, provider, ids));
				}
				let moving: Promise<void> | undefined;
				switch (move) {
					case "register":
						register(owner, second);
						break;
					case "reload":
						configure(second);
						moving = owner.refresh("offline");
						break;
					case "unregisterProvider":
						owner.unregisterProvider(provider);
						break;
					case "fetcher":
						fetcher(owner);
						break;
				}
				held.resolve();
				await listing;
				await moving;
				// Oracle: a main-thread registry built with the new inputs, which has no stored list for them.
				const fresh = make();
				if (move === "register") register(fresh, second);
				if (move === "fetcher") fetcher(fresh);
				const expected = rosterAnswers(fresh, provider, ids);
				expect(expected.found).toEqual([undefined, undefined, undefined]);
				expect(expected.available.length).toBeGreaterThan(0);
				const ownerAnswers = rosterAnswers(owner, provider, ids);
				await flushToMirrors();
				expect({ main: ownerAnswers, worker: await probe.rosterAnswers(owner, provider, ids) }).toEqual({
					main: expected,
					worker: expected,
				});
				expect(seen).toEqual([ids[0]]);
			} finally {
				held.resolve();
				for (const made of registries) made.dispose();
			}
		},
		120_000,
	);

	it("drops providers main unregisters or whose extension source goes away", async () => {
		expect(await probe.providerModels(registry, PROVIDER)).toBe("[]");
		registry.registerProvider(PROVIDER, runtimeConfig({ apiKeys: [], aborted: false }), SOURCE);
		registry.registerProvider(
			DYNAMIC_PROVIDER,
			{
				baseUrl: "https://unit-dynamic-mirror.example.invalid/v1",
				api: "openai-completions",
				apiKey: "dynamic-literal-key",
				models: [modelDefinition("static-dyn")],
			},
			DYNAMIC_SOURCE,
		);
		await flushToMirrors();
		expect(await probe.find(registry, PROVIDER, "runtime-model")).toBeDefined();
		expect(await probe.find(registry, DYNAMIC_PROVIDER, "static-dyn")).toBeDefined();

		registry.unregisterProvider(PROVIDER);
		await flushToMirrors();
		expect(await probe.find(registry, PROVIDER, "runtime-model")).toBeUndefined();
		expect(await probe.providerModels(registry, PROVIDER)).toBe(mainProviderModels(PROVIDER));

		registry.syncExtensionSources([]);
		await flushToMirrors();
		expect(await probe.find(registry, DYNAMIC_PROVIDER, "static-dyn")).toBeUndefined();
	});

	it("shares one record of cooling models: each side passes over what the other cooled, and the later end stands", async () => {
		const start = Date.now();
		const route = "openai/gpt-4o";
		registry.suppressSelector(route, start + 60_000, { cause: "usage: weekly limit" });
		expect(await probe.cooldown(registry, route)).toEqual({ untilMs: start + 60_000, cause: "usage: weekly limit" });

		// A shorter end the worker records answers with main's longer one, before any update of main's.
		registry.suppressSelector(route, start + 3_600_000, { cause: "usage: weekly limit" });
		expect((await probe.suppress(registry, route, start + 300_000)).untilMs).toBe(start + 3_600_000);

		await probe.suppress(registry, "openai/gpt-4o-mini", start + 300_000);
		expect(registry.selectorSuppression("openai/gpt-4o-mini")).toEqual({
			untilMs: start + 300_000,
			cause: "error: 502",
		});
	});

	it("keeps main the only source of runtime registrations", async () => {
		expect(await probe.registerLocally(registry, "unit-worker-local")).toBe(false);
		expect(registry.find("unit-worker-local", "worker-local-model")).toBeUndefined();
	});

	it("prewarms a worker's mirror that later changes still reach", async () => {
		await prewarmModelRegistryMirror(fixture.peer, registry);
		registry.registerProvider(PROVIDER, runtimeConfig({ apiKeys: [], aborted: false }), SOURCE);
		await flushToMirrors();
		expect(await probe.providerModels(registry, PROVIDER)).toBe(mainProviderModels(PROVIDER));
	});
});
