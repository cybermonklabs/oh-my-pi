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
import { newRefusalScope, refusalFilteredCandidates, runInRefusalScope } from "../session/refusal-scope";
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
 * The stdio gateway's routes: a request whose body names a `model` selector tries each of its
 * {@link selectorCandidates} in turn, moving on when an attempt answers with an error status; any other request
 * goes to the routes as it is. Each such request is one operation (`refusal-scope.ts`): after OpenAI refuses it
 * with `cyber_policy`, its walk sends it to no other OpenAI or unknown-family model, and the next request starts
 * fresh.
 */
export function createSelectorRouter(
	storage: AuthStorage,
	settings: Settings,
	registry: Pick<ModelRegistry, "getAll" | "getAvailable">,
): { route(req: Request): Promise<Response>; close(): void } {
	// Candidates are routed by their exact `provider/id[@upstream]`, so the
	// router only ever resolves a model this process picked for the request.
	const routed = new Map<string, Model<Api>>();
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
		// The request's whole walk is one operation with a fresh scope: the model-call guard arms it when OpenAI
		// refuses an attempt, and the shared filter then drops the later OpenAI and unknown-family candidates.
		const scope = newRefusalScope();
		return runInRefusalScope(async () => {
			for (const model of refusalFilteredCandidates(candidates, candidate => candidate, scope)) {
				const key = formatModelStringWithRouting(model);
				routed.set(key, model);
				const attempt = new Request(req.url, {
					method: req.method,
					headers: req.headers,
					body: JSON.stringify({ ...body, model: key }),
				});
				const refusedBefore = scope.openAiFamilyRefused;
				response = await router.route(attempt, STDIO_PEER);
				// This attempt was OpenAI's refusal (the gateway answers it with a 400): the walk goes on to a model
				// of another family, and ends with the refusal when none is left.
				if (!refusedBefore && scope.openAiFamilyRefused) {
					logger.warn("auth-gateway stdio attempt refused", { selector, model: key, status: response.status });
					continue;
				}
				// 400 is the request's own fault and 499 its caller's: another model would fare no better.
				if (response.status <= 400 || response.status === 499) return response;
				logger.warn("auth-gateway stdio attempt failed", { selector, model: key, status: response.status });
			}
			return response;
		}, scope);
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
	const { route, close } = createSelectorRouter(storage, settings, registry);

	try {
		await serveAuthGatewayStdio({ input, write: line => process.stdout.write(line), route, version: VERSION });
	} finally {
		close();
		storage.close();
	}
	// Idle provider sockets and settings timers would otherwise keep the process alive past stdin's end.
	await postmortem.quit(0);
}
