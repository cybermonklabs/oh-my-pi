/**
 * `omp auth-gateway stdio`: the gateway's routes as JSON lines on stdin and
 * stdout (`serveAuthGatewayStdio`), for a parent process that wants omp's
 * inference without an HTTP listener or a bearer token.
 *
 * Unlike `serve` it runs on this omp's own credentials (the broker when one is
 * configured, else the local store), models (`models.yml` and extension
 * providers included) and settings. A request's `model` is an omp model
 * selector, as `--model` takes it ({@link selectorCandidates}); an attempt
 * that fails before its reply starts moves on to the next candidate. Serving
 * ends when stdin does.
 */
import type { Api, AuthStorage, Model } from "@oh-my-pi/pi-ai";
import type { ModelKind } from "@oh-my-pi/pi-catalog/types";
import {
	createAuthGatewayRouter,
	gatewayCanServe,
	gatewayChatAdmission,
	serveAuthGatewayStdio,
} from "@oh-my-pi/pi-ai/auth-gateway";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { RefusalWalk } from "@oh-my-pi/pi-ai/refusal-walk";
import { supportsRateLimitRetryControl } from "@oh-my-pi/pi-ai/utils/rate-limit-retry";
import { getProjectDir, isRecord, logger, postmortem, VERSION } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../config/model-registry";
import {
	disabledProviderIds,
	enabledProviderModels,
	formatModelStringWithRouting,
	getModelMatchPreferences,
	normalizeModelPatternList,
	registryProviderId,
	resolveCliModel,
} from "../config/model-resolver";
import { Settings } from "../config/settings";
import { claimRpcInput } from "../modes/rpc/rpc-input";
import { discoverAuthStorage, loadCliExtensionProviders } from "../sdk";
import {
	chainServedNotice,
	resolveListDisabledRoleChain,
	resolveUnservedSelectorChain,
	type UnservedChainRegistry,
} from "../session/retry-fallback-chains";
import { expandOnlineTinyModelFallbacks } from "../tiny/online-candidates";

/** Names the caller in the gateway's logs. */
const STDIO_PEER = "stdio";

/** Model kind each non-chat route serves; other paths are chat routes. */
const ROUTE_KINDS: Record<string, ModelKind> = {
	"/v1/systemone": "judge",
	"/alpha/decisions": "judge",
	"/v1/images/generations": "image",
	"/v1/images": "image",
	"/v1/images/edits": "image",
	"/v1/audio/speech": "tts",
	"/v1/audio/transcriptions": "stt",
	"/v1/embeddings": "embedding",
	"/v1/rerank": "rerank",
	"/v1/videos": "video",
};

/**
 * Catalog kinds the gateway has a route for. Other kinds (tiny, search) have no
 * wire, so `/v1/models` never advertises them.
 */
export const GATEWAY_MODEL_KINDS: readonly ModelKind[] = ["chat", ...new Set(Object.values(ROUTE_KINDS))];

/**
 * The models a request naming `selector` may run on, in order: the model
 * `--model` would pick among models of `kind` (the first entry of a comma
 * list that resolves), then that model's configured `retry.fallbackChains`
 * (its role's chain when the entry named a role; never the role's built-in
 * priority list). An entry that names no model this process may run on
 * (another provider's copy without credentials, a role whose models cannot
 * serve) runs on the entries of its own chain that can, as a session does
 * ({@link resolveUnservedSelectorChain}). A role every model of which is on a
 * disabled provider runs on its chain only where every entry of the list is on
 * a disabled provider ({@link resolveListDisabledRoleChain}). Empty when no
 * entry resolves.
 */
export function selectorCandidates(
	selector: string,
	settings: Settings,
	registry: UnservedChainRegistry,
	kind: ModelKind = "chat",
): Model<Api>[] {
	return selectorCandidatesWithNotice(selector, settings, registry, kind).map(candidate => candidate.model);
}

/** Candidates with the notice for the disabled role each one serves, if any. */
function selectorCandidatesWithNotice(
	selector: string,
	settings: Settings,
	registry: UnservedChainRegistry,
	kind: ModelKind = "chat",
): Array<{ model: Model<Api>; notice?: string }> {
	// A model on a provider the settings disable is no candidate, as a typed selector reads it: the chain expansion
	// below resolves entries, and a role's other models, among the enabled providers' models only.
	const available = enabledProviderModels(registry.getAvailable(kind), disabledProviderIds(settings));
	const scoped: UnservedChainRegistry = {
		getAll: () => registry.getAll(kind),
		getAvailable: () => registry.getAvailable(kind),
		find: (provider, id) => registry.find(provider, id),
		hasProvider: provider => registry.hasProvider(provider),
		hasConfiguredAuth: model => registry.hasConfiguredAuth(model),
		hasConfiguredProviderNameAuth: name => registry.hasConfiguredProviderNameAuth(name),
		getProviderId: name => registryProviderId(registry, name),
	};
	const unique = (models: Array<{ model: Model<Api>; notice?: string }>) => {
		const seen = new Set<string>();
		return models.filter(candidate => {
			const key = formatModelStringWithRouting(candidate.model);
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
	};
	const preferences = getModelMatchPreferences(settings);
	const listChain = resolveListDisabledRoleChain({ selector, settings, modelRegistry: scoped, preferences });
	if (listChain && listChain.chain.entries.length > 0) {
		const { disabled } = listChain.chain;
		return unique(
			listChain.chain.entries.map(entry => ({
				model: entry.model,
				notice: chainServedNotice(listChain.selector, { disabled, via: entry.via }),
			})),
		);
	}
	for (const pattern of normalizeModelPatternList(selector)) {
		const resolved = resolveCliModel({ cliModel: pattern, modelRegistry: scoped, settings });
		const { model, configuredRole } = resolved;
		if (model) {
			return unique(
				[model, ...expandOnlineTinyModelFallbacks(model, settings, available, configuredRole)].map(candidate => ({
					model: candidate,
				})),
			);
		}
		// A role on a disabled provider serves through the list's decision above, or not at all.
		if (resolved.disabledProvider !== undefined) continue;
		const chain = resolveUnservedSelectorChain({
			selector: pattern.trim(),
			role:
				configuredRole !== undefined
					? { name: configuredRole, patterns: resolved.configuredPatterns ?? [] }
					: undefined,
			settings,
			modelRegistry: scoped,
			preferences,
		});
		if (chain && chain.entries.length > 0) return unique(chain.entries.map(entry => ({ model: entry.model })));
	}
	return [];
}

/**
 * The gateway router's model lookup: the model this process picked for the
 * request, or for a video poll or download (a bodiless GET whose stateless job
 * id names the model) the available video model it names.
 */
export function stdioModelResolver(
	routed: ReadonlyMap<string, Model<Api>>,
	registry: Pick<ModelRegistry, "getAvailable">,
): (id: string) => Model<Api> | undefined {
	return id => routed.get(id) ?? registry.getAvailable("video").find(model => `${model.provider}/${model.id}` === id);
}

/**
 * The stdio gateway's routes: a request whose body names a `model` selector
 * tries each of its {@link selectorCandidates} in turn, moving on when an
 * attempt answers with an error status; any other request goes to the routes
 * as it is. After OpenAI refuses the request with `cyber_policy`, its walk
 * sends it to no other OpenAI or unknown-family model (`refusal-walk.ts`), and
 * the refusal is the answer unless a later model serves the request; each
 * request walks on its own.
 */
export function createSelectorRouter(
	storage: AuthStorage,
	settings: Settings,
	registry: UnservedChainRegistry,
): { route(req: Request): Promise<Response>; close(): void } {
	// Candidates are routed by their exact `provider/id[@upstream]`, so the
	// router only ever resolves a model this process picked for the request.
	const routed = new Map<string, Model<Api>>();
	const resolveModel = stdioModelResolver(routed, registry);
	// `settings` is the router's own (its `disabledProviders` may differ from the registry's): `/v1/models` lists no
	// model on a provider it disables, and `/v1/usage` and `/v1/credentials/check` leave that provider's accounts out,
	// as `omp auth-gateway serve` does.
	const router = createAuthGatewayRouter({
		storage,
		resolveModel,
		listModels: () =>
			GATEWAY_MODEL_KINDS.flatMap(kind =>
				enabledProviderModels(registry.getAvailable(kind), disabledProviderIds(settings)),
			),
		excludeProviders: disabledProviderIds(settings),
	});
	const route = async (req: Request): Promise<Response> => {
		// Spotlight's `model` names a Stencil Cloud model, not an omp model selector.
		if (new URL(req.url).pathname === "/v1/spotlight") return router.route(req, STDIO_PEER);
		// Unparseable bodies pass through for the route to reject in its own wire format.
		const body: unknown = req.body
			? await req
					.clone()
					.json()
					.catch(() => undefined)
			: undefined;
		if (!isRecord(body) || typeof body.model !== "string") return router.route(req, STDIO_PEER);
		const selector = body.model;
		const kind = ROUTE_KINDS[new URL(req.url).pathname] ?? "chat";
		const candidates = selectorCandidatesWithNotice(selector, settings, registry, kind);
		let response = Response.json(
			{ error: { message: `No available model matches "${selector}"`, type: "invalid_request_error" } },
			{ status: 404 },
		);
		// This request's own walk: after OpenAI refuses it, its OpenAI and
		// unknown-family candidates are skipped.
		const walk = new RefusalWalk();
		// A streamed reply's status is 200 before the provider answers, so this
		// walk can only move on from a request that is not streamed, and only
		// those ask the provider to hand a rate limit back after one request.
		// `/v1/pi/stream` streams unless the body says `stream: false`; the wire
		// formats stream only when it says `stream: true`.
		const walkable = new URL(req.url).pathname.endsWith("/v1/pi/stream")
			? body.stream === false
			: body.stream !== true;
		const send = (model: Model<Api>, takeRateLimit: boolean): Promise<Response> => {
			const key = formatModelStringWithRouting(model);
			routed.set(key, model);
			const attempt = new Request(req.url, {
				method: req.method,
				headers: req.headers,
				body: JSON.stringify({ ...body, model: key }),
				signal: req.signal,
			});
			return router.route(attempt, STDIO_PEER, undefined, takeRateLimit ? { retryRateLimits: false } : undefined);
		};
		// The gateway's own chat admission of each candidate (model resolution and
		// the non-chat refusal), as dispatch would decide it; undefined when no
		// chat route takes the request or its body does not parse, where dispatch
		// answers for itself.
		const admissions = candidates.map(({ model }) => {
			const key = formatModelStringWithRouting(model);
			routed.set(key, model);
			try {
				return gatewayChatAdmission({ resolveModel }, req, { ...body, model: key });
			} catch {
				return undefined;
			}
		});
		// A later candidate is a fallback only if the gateway would send this
		// request to it: admitted, with a credential dispatch can resolve under
		// the session it uses (the registry's auth:none sentinel alone does not
		// establish that), and not skipped by this request's walk after a
		// refusal. Each candidate judges the later ones as they are now.
		const laterCandidateUsable = async (from: number): Promise<boolean> => {
			for (let next = from; next < candidates.length; next++) {
				if (walk.skips(candidates[next].model)) continue;
				const admission = admissions[next];
				if (!admission || "status" in admission) continue;
				try {
					if (await gatewayCanServe(storage, admission.model, admission.sessionId, req.signal)) return true;
				} catch {
					req.signal.throwIfAborted();
				}
			}
			return false;
		};
		// OpenAI's refusal of this request, once a candidate returned it.
		let refusal: Response | undefined;
		for (const [index, { model, notice }] of candidates.entries()) {
			if (walk.skips(model)) continue;
			// A fallback the gateway refuses for this request before sending
			// anything (a non-chat model on a chat route) is no candidate here; the
			// selected model itself is sent, so its refusal reaches the client.
			const admission = admissions[index];
			if (index > 0 && admission && "status" in admission) continue;
			// A later candidate that can serve could take this request, so fast-fail
			// its rate limit and move on; the last usable candidate keeps its retries.
			const nextCandidateUsable =
				walkable && supportsRateLimitRetryControl(model) && (await laterCandidateUsable(index + 1));
			response = await send(model, nextCandidateUsable);
			const key = formatModelStringWithRouting(model);
			// OpenAI's refusal, which the gateway answers with a 400 naming
			// `cyber_policy`, ends this attempt: the walk goes on to a model of
			// another family, and ends with the refusal when none is left.
			if (
				response.status >= 400 &&
				walk.note(model, { code: AIError.responseErrorCode(await response.clone().text()) })
			) {
				logger.warn("auth-gateway stdio attempt refused", { selector, model: key, status: response.status });
				refusal ??= response;
				continue;
			}
			// Success and a client cancellation (499) return the reply as it is. A
			// 400 is the request's own fault, so no other candidate would fare
			// better: the walk ends with it. Fast-failing a model is final
			// here — there is no second pass, which is the point: the provider
			// ladder is the latency this avoids, and the last candidate still
			// keeps its full retries.
			if (response.status < 400 || response.status === 499) {
				if (response.status < 400 && notice) process.stderr.write(`${notice}\n`);
				return response;
			}
			// After the refusal, a later candidate that answers with an error (its
			// own 400, a rate limit, a 5xx, a credential it has not got) answers
			// nothing: the client gets the refusal, which no retry cures, rather
			// than the fallback's failure, which invites a retry that sends the
			// refused content to OpenAI again.
			if (response.status === 400) return refusal ?? response;
			logger.warn("auth-gateway stdio attempt failed", { selector, model: key, status: response.status });
		}
		// No candidate served: the refusal when OpenAI refused the request, else
		// the last candidate's actual response.
		return refusal ?? response;
	};
	return { route, close: () => router.close() };
}

/** Serves the gateway on stdin/stdout until stdin ends, then exits. */
export async function runAuthGatewayStdio(): Promise<void> {
	// Claimed before extension discovery so no in-process module can read the protocol's input.
	const input = claimRpcInput();
	const cwd = getProjectDir();
	const settings = await Settings.init({ cwd });
	const storage = await discoverAuthStorage(undefined, { settings });
	const registry = new ModelRegistry(storage);
	await registry.refresh();
	await loadCliExtensionProviders(registry, settings, cwd);

	const router = createSelectorRouter(storage, settings, registry);
	// Flushable, unlike `process.stdout`: quitting before a pipe drains truncates responses.
	const stdout = Bun.stdout.writer();
	try {
		await serveAuthGatewayStdio({
			input,
			write: line => {
				stdout.write(line);
				void stdout.flush();
			},
			route: router.route,
			version: VERSION,
		});
	} finally {
		router.close();
		storage.close();
		await stdout.flush();
	}
	// Idle provider sockets and settings timers would otherwise keep the process alive past stdin's end.
	await postmortem.quit(0);
}
