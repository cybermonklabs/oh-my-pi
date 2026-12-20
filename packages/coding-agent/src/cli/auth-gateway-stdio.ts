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
import {
	createAuthGatewayRouter,
	gatewayCanServe,
	gatewayChatAdmission,
	serveAuthGatewayStdio,
} from "@oh-my-pi/pi-ai/auth-gateway";
import { supportsRateLimitRetryControl } from "@oh-my-pi/pi-ai/utils/rate-limit-retry";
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

/**
 * The models a request naming `selector` may run on, in order: the model
 * `--model` would pick (the first entry of a comma list that resolves), then
 * that model's configured `retry.fallbackChains` (its role's chain when the
 * entry named a role; never the role's built-in priority list). An entry that
 * names no model this process may run on (another provider's copy without
 * credentials, a role whose models cannot serve) runs on the entries of its
 * own chain that can, as a session does ({@link resolveUnservedSelectorChain}).
 * A role every model of which is on a disabled provider runs on its chain only
 * where every entry of the list is on a disabled provider ({@link resolveListDisabledRoleChain}).
 * Empty when no entry resolves.
 */
export function selectorCandidates(
	selector: string,
	settings: Settings,
	registry: UnservedChainRegistry,
): Model<Api>[] {
	return selectorCandidatesWithNotice(selector, settings, registry).map(candidate => candidate.model);
}

/** Candidates with the notice for the disabled role each one serves, if any. */
function selectorCandidatesWithNotice(
	selector: string,
	settings: Settings,
	registry: UnservedChainRegistry,
): Array<{ model: Model<Api>; notice?: string }> {
	// A model on a provider the settings disable is no candidate, as a typed selector reads it: the chain expansion
	// below resolves entries, and a role's other models, among the enabled providers' models only.
	const available = enabledProviderModels(registry.getAvailable(), disabledProviderIds(settings));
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
	const listChain = resolveListDisabledRoleChain({ selector, settings, modelRegistry: registry, preferences });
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
		const resolved = resolveCliModel({ cliModel: pattern, modelRegistry: registry, settings });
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
			modelRegistry: registry,
			preferences,
		});
		if (chain && chain.entries.length > 0) return unique(chain.entries.map(entry => ({ model: entry.model })));
	}
	return [];
}

/**
 * The stdio gateway's routes: a request whose body names a `model` selector
 * tries each of its {@link selectorCandidates} in turn, moving on when an
 * attempt answers with an error status; any other request goes to the routes
 * as it is.
 */
export function createSelectorRouter(
	storage: AuthStorage,
	settings: Settings,
	registry: UnservedChainRegistry,
): { route(req: Request): Promise<Response>; close(): void } {
	// Candidates are routed by their exact `provider/id[@upstream]`, so the
	// router only ever resolves a model this process picked for the request.
	const routed = new Map<string, Model<Api>>();
	const resolveModel = (id: string): Model<Api> | undefined => routed.get(id);
	// `settings` is the router's own (its `disabledProviders` may differ from the registry's): `/v1/models` lists no
	// model on a provider it disables, and `/v1/usage` and `/v1/credentials/check` leave that provider's accounts out,
	// as `omp auth-gateway serve` does.
	const router = createAuthGatewayRouter({
		storage,
		resolveModel,
		listModels: () => enabledProviderModels(registry.getAvailable(), disabledProviderIds(settings)),
		excludeProviders: disabledProviderIds(settings),
	});
	const route = async (req: Request): Promise<Response> => {
		// Unparseable bodies pass through for the route to reject in its own wire format.
		const body: unknown = req.body
			? await req
					.clone()
					.json()
					.catch(() => undefined)
			: undefined;
		if (!isRecord(body) || typeof body.model !== "string") return router.route(req, STDIO_PEER);
		const selector = body.model;
		const candidates = selectorCandidatesWithNotice(selector, settings, registry);
		let response = Response.json(
			{ error: { message: `No available model matches "${selector}"`, type: "invalid_request_error" } },
			{ status: 404 },
		);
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
		const admissions = candidates.map(candidate => {
			const key = formatModelStringWithRouting(candidate.model);
			routed.set(key, candidate.model);
			try {
				return gatewayChatAdmission({ resolveModel }, req, { ...body, model: key });
			} catch {
				return undefined;
			}
		});
		// A later candidate is a fallback only if the gateway would send this
		// request to it: admitted, with a credential dispatch can resolve under
		// the session it uses (the registry's auth:none sentinel alone does not
		// establish that). Each candidate judges the later ones as they are now.
		const laterCandidateUsable = async (from: number): Promise<boolean> => {
			for (let next = from; next < candidates.length; next++) {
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
		for (const [index, { model, notice }] of candidates.entries()) {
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
			// Success and a client cancellation (499) return the reply as it is. A
			// 400 is the request's own fault, so no other candidate would fare
			// better: return it rather than walk on. Fast-failing a model is final
			// here — there is no second pass, which is the point: the provider
			// ladder is the latency being removed, and the last candidate still
			// keeps its full retries.
			if (response.status < 400 || response.status === 499 || response.status === 400) {
				if (response.status < 400 && notice) process.stderr.write(`${notice}\n`);
				return response;
			}
			logger.warn("auth-gateway stdio attempt failed", {
				selector,
				model: formatModelStringWithRouting(model),
				status: response.status,
			});
		}
		// No candidate served: return the last candidate's actual response.
		return response;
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
	try {
		await serveAuthGatewayStdio({
			input,
			write: line => process.stdout.write(line),
			route: router.route,
			version: VERSION,
		});
	} finally {
		router.close();
		storage.close();
	}
	// Idle provider sockets and settings timers would otherwise keep the process alive past stdin's end.
	await postmortem.quit(0);
}
