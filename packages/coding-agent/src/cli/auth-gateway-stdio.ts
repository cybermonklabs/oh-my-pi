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
import type { Api, Model } from "@oh-my-pi/pi-ai";
import type { ModelKind } from "@oh-my-pi/pi-catalog/types";
import { createAuthGatewayRouter, serveAuthGatewayStdio } from "@oh-my-pi/pi-ai/auth-gateway";
import { getProjectDir, isRecord, logger, postmortem, VERSION } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../config/model-registry";
import {
	disabledProviderIds,
	enabledProviderModels,
	formatModelStringWithRouting,
	getModelMatchPreferences,
	normalizeModelPatternList,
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

	// Candidates are routed by their exact `provider/id[@upstream]`, so the
	// router only ever resolves a model this process picked for the request.
	const routed = new Map<string, Model<Api>>();
	// `settings` is the router's own (its `disabledProviders` may differ from the registry's): `/v1/models` lists no
	// model on a provider it disables, and `/v1/usage` and `/v1/credentials/check` leave that provider's accounts out,
	// as `omp auth-gateway serve` does.
	const router = createAuthGatewayRouter({
		storage,
		resolveModel: stdioModelResolver(routed, registry),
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
		for (const { model, notice } of candidates) {
			const key = formatModelStringWithRouting(model);
			routed.set(key, model);
			const attempt = new Request(req.url, {
				method: req.method,
				headers: req.headers,
				body: JSON.stringify({ ...body, model: key }),
			});
			response = await router.route(attempt, STDIO_PEER);
			// 400 is the request's own fault and 499 its caller's: another model would fare no better.
			if (response.status <= 400 || response.status === 499) {
				if (response.status < 400 && notice) process.stderr.write(`${notice}\n`);
				return response;
			}
			logger.warn("auth-gateway stdio attempt failed", { selector, model: key, status: response.status });
		}
		return response;
	};

	// Flushable, unlike `process.stdout`: quitting before a pipe drains truncates responses.
	const stdout = Bun.stdout.writer();
	try {
		await serveAuthGatewayStdio({
			input,
			write: line => {
				stdout.write(line);
				void stdout.flush();
			},
			route,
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
