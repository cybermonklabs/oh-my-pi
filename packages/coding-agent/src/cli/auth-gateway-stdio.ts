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
import * as AIError from "@oh-my-pi/pi-ai/error";
import { supportsRateLimitRetryControl } from "@oh-my-pi/pi-ai/utils/rate-limit-retry";
import { getProjectDir, isRecord, logger, postmortem, VERSION } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../config/model-registry";
import { formatModelStringWithRouting, normalizeModelPatternList, resolveCliModel } from "../config/model-resolver";
import { Settings } from "../config/settings";
import { claimRpcInput } from "../modes/rpc/rpc-input";
import { RefusalWalk } from "@oh-my-pi/pi-ai/refusal-walk";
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
 * as it is. After OpenAI refuses the request with `cyber_policy`, its walk
 * sends it to no other OpenAI or unknown-family model (`refusal-walk.ts`), and
 * the refusal is the answer unless a later model serves the request; each
 * request walks on its own.
 */
export function createSelectorRouter(
	storage: AuthStorage,
	settings: Settings,
	registry: Pick<ModelRegistry, "getAll" | "getAvailable">,
): { route(req: Request): Promise<Response>; close(): void } {
	// Candidates are routed by their exact `provider/id[@upstream]`, so the
	// router only ever resolves a model this process picked for the request.
	const routed = new Map<string, Model<Api>>();
	const resolveModel = (id: string): Model<Api> | undefined => routed.get(id);
	const router = createAuthGatewayRouter({
		storage,
		resolveModel,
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
		const admissions = candidates.map(candidate => {
			const key = formatModelStringWithRouting(candidate);
			routed.set(key, candidate);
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
				if (walk.skips(candidates[next])) continue;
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
		for (const [index, model] of candidates.entries()) {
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
			// A failure whose refusal no reader could tell (its text says `outcome unknown, not resent`, in the
			// provider's own body or in the error the gateway rendered) ends this walk: no candidate of any family
			// gets the request again, and the client reads the note.
			const failureText = response.status >= 400 ? await response.clone().text() : undefined;
			if (failureText !== undefined && AIError.isOutcomeUnknown(AIError.responseErrorDetail(failureText).detail)) {
				logger.warn("auth-gateway stdio attempt outcome unknown", {
					selector,
					model: key,
					status: response.status,
				});
				return refusal ?? response;
			}
			// OpenAI's refusal, which the gateway answers with a 400 naming
			// `cyber_policy`, ends this attempt: the walk goes on to a model of
			// another family, and ends with the refusal when none is left.
			if (failureText !== undefined && walk.note(model, { code: AIError.responseErrorCode(failureText) })) {
				logger.warn("auth-gateway stdio attempt refused", { selector, model: key, status: response.status });
				refusal ??= response;
				continue;
			}
			// Success and a client cancellation (499) return the reply as it is. A
			// 400 is the request's own fault, so no other candidate would fare
			// better: the walk ends with it. Fast-failing a model is final here —
			// there is no second pass, which is the point: the provider ladder is
			// the latency being removed, and the last candidate still keeps its
			// full retries.
			if (response.status < 400 || response.status === 499) return response;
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
