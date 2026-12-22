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
import { createAuthGatewayRouter, serveAuthGatewayStdio } from "@oh-my-pi/pi-ai/auth-gateway";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { RefusalWalk } from "@oh-my-pi/pi-ai/refusal-walk";
import { getProjectDir, isRecord, logger, postmortem, VERSION } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../config/model-registry";
import { formatModelStringWithRouting, normalizeModelPatternList, resolveCliModel } from "../config/model-resolver";
import { Settings } from "../config/settings";
import { claimRpcInput } from "../modes/rpc/rpc-input";
import { discoverAuthStorage, loadCliExtensionProviders } from "../sdk";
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
 * priority list). Empty when no entry resolves.
 */
export function selectorCandidates(
	selector: string,
	settings: Settings,
	registry: Pick<ModelRegistry, "getAll" | "getAvailable"> & Partial<Pick<ModelRegistry, "hasProvider">>,
	kind: ModelKind = "chat",
): Model<Api>[] {
	const available = registry.getAvailable(kind);
	const scoped = {
		getAll: () => registry.getAll(kind),
		getAvailable: () => available,
		hasProvider: registry.hasProvider?.bind(registry),
	};
	for (const pattern of normalizeModelPatternList(selector)) {
		const { model, configuredRole } = resolveCliModel({ cliModel: pattern, modelRegistry: scoped, settings });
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
	registry: Pick<ModelRegistry, "getAll" | "getAvailable"> & Partial<Pick<ModelRegistry, "hasProvider">>,
): { route(req: Request): Promise<Response>; close(): void } {
	// Candidates are routed by their exact `provider/id[@upstream]`, so the
	// router only ever resolves a model this process picked for the request.
	const routed = new Map<string, Model<Api>>();
	const router = createAuthGatewayRouter({
		storage,
		resolveModel: stdioModelResolver(routed, registry),
		listModels: () => GATEWAY_MODEL_KINDS.flatMap(kind => registry.getAvailable(kind)),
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
		const candidates = selectorCandidates(selector, settings, registry, kind);
		let response = Response.json(
			{ error: { message: `No available model matches "${selector}"`, type: "invalid_request_error" } },
			{ status: 404 },
		);
		// This request's own walk: after OpenAI refuses it, its OpenAI and
		// unknown-family candidates are skipped.
		const walk = new RefusalWalk();
		// OpenAI's refusal of this request, once a candidate returned it.
		let refusal: Response | undefined;
		for (const model of walk.candidates(candidates, candidate => candidate)) {
			const key = formatModelStringWithRouting(model);
			routed.set(key, model);
			const attempt = new Request(req.url, {
				method: req.method,
				headers: req.headers,
				body: JSON.stringify({ ...body, model: key }),
			});
			response = await router.route(attempt, STDIO_PEER);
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
			// Success and a client cancellation (499) return the reply as it is.
			if (response.status < 400 || response.status === 499) return response;
			// A 400 is the request's own fault, so no other candidate would fare
			// better: the walk ends with it. After the refusal, a later candidate
			// that answers with an error (its own 400, a rate limit, a 5xx, a
			// credential it has not got) answers nothing: the client gets the
			// refusal, which no retry cures, rather than the fallback's failure,
			// which invites a retry that sends the refused content to OpenAI again.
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
