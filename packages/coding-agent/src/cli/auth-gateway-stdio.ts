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
import { createAuthGatewayRouter, serveAuthGatewayStdio } from "@oh-my-pi/pi-ai/auth-gateway";
import { getProjectDir, isRecord, logger, postmortem, VERSION } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../config/model-registry";
import { formatModelStringWithRouting, normalizeModelPatternList, resolveCliModel } from "../config/model-resolver";
import { Settings } from "../config/settings";
import { claimRpcInput } from "../modes/rpc/rpc-input";
import { discoverAuthStorage, loadCliExtensionProviders } from "../sdk";
import { expandOnlineTinyModelFallbacks } from "../tiny/online-candidates";

/** Names the caller in the gateway's logs. */
const STDIO_PEER = "stdio";

/**
 * The models a request naming `selector` may run on, in order: the model
 * `--model` would pick (the first entry of a comma list that resolves), then
 * that model's configured `retry.fallbackChains` (its role's chain when the
 * entry named a role; never the role's built-in priority list). Empty when no
 * entry resolves.
 */
export function selectorCandidates(
	selector: string,
	settings: Settings,
	registry: Pick<ModelRegistry, "getAll" | "getAvailable">,
): Model<Api>[] {
	const available = registry.getAvailable();
	for (const pattern of normalizeModelPatternList(selector)) {
		const { model, configuredRole } = resolveCliModel({ cliModel: pattern, modelRegistry: registry, settings });
		if (!model) continue;
		const chain = expandOnlineTinyModelFallbacks(model, settings, available, configuredRole);
		const seen = new Set<string>();
		return [model, ...chain].filter(candidate => {
			const key = formatModelStringWithRouting(candidate);
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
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
	registry: Pick<ModelRegistry, "getAll" | "getAvailable" | "getApiKey">,
): { route(req: Request): Promise<Response>; close(): void } {
	// Candidates are routed by their exact `provider/id[@upstream]`, so the
	// router only ever resolves a model this process picked for the request.
	const routed = new Map<string, Model<Api>>();
	/** Whether a candidate's credentials resolved, by `provider/id[@upstream]`; read once per process. */
	const keyed = new Map<string, boolean>();
	const router = createAuthGatewayRouter({
		storage,
		resolveModel: id => routed.get(id),
		listModels: () => registry.getAvailable(),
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
		const candidates = selectorCandidates(selector, settings, registry);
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
		for (const [index, model] of candidates.entries()) {
			const key = formatModelStringWithRouting(model);
			routed.set(key, model);
			const attempt = new Request(req.url, {
				method: req.method,
				headers: req.headers,
				body: JSON.stringify({ ...body, model: key }),
			});
			// A later candidate is a route only once its credentials resolve: a
			// keyless one answers 401, which would replace a rate limit the
			// provider's own retries could still have ridden out. Each candidate's
			// answer is kept for this process, so a cold `!command` key runs once
			// rather than before every request.
			const nextCandidateUsable =
				walkable &&
				index < candidates.length - 1 &&
				(await hasUsableGatewayCandidate(registry, candidates, index + 1, keyed));
			response = await router.route(
				attempt,
				STDIO_PEER,
				undefined,
				nextCandidateUsable ? { retryRateLimits: false } : undefined,
			);
			// 400 is the request's own fault and 499 its caller's: another model would fare no better.
			if (response.status <= 400 || response.status === 499) return response;
			logger.warn("auth-gateway stdio attempt failed", { selector, model: key, status: response.status });
		}
		return response;
	};
	return { route, close: () => router.close() };
}

/**
 * Whether a candidate at or after `from` has credentials to send. A lookup that
 * fails answers `false`: an unknown route is not one to give up retries for.
 */
async function hasUsableGatewayCandidate(
	registry: Pick<ModelRegistry, "getApiKey">,
	candidates: Model<Api>[],
	from: number,
	keyed: Map<string, boolean>,
): Promise<boolean> {
	for (let index = from; index < candidates.length; index++) {
		const candidate = candidates[index];
		const key = formatModelStringWithRouting(candidate);
		let usable = keyed.get(key);
		if (usable === undefined) {
			try {
				usable = (await registry.getApiKey(candidate)) !== undefined;
			} catch {
				usable = false;
			}
			keyed.set(key, usable);
		}
		if (usable) return true;
	}
	return false;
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
