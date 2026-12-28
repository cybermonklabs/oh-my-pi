import type { AssistantMessage, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { isSameModelTurn } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { wireModel } from "@oh-my-pi/pi-ai/providers/wire-model";
import { servingRouteKey } from "../config/model-resolver";
import { endpointUrlWithoutCredentials } from "../utils/endpoint-url";
import { promptCacheModelKey } from "./settings-stream-fn";

type RouteTurn = Pick<AssistantMessage, "provider" | "api" | "model" | "promptCacheModelKey" | "servingRouteKey">;

/** The Kimi Code API formats a request can go out in; without one it goes out in the model's catalog format. */
const KIMI_API_FORMATS = [
	undefined,
	"openai",
	"anthropic",
] as const satisfies readonly SimpleStreamOptions["kimiApiFormat"][];

/**
 * The endpoint a stamped wire key names (`promptCacheModelKey`: provider, id, wire API, endpoint), read from the turn
 * as the request that wrote it reached it. Undefined for a turn with no wire key, or a key no writer of ours wrote.
 */
function stampedEndpoint(wireKey: string | undefined): string | undefined {
	if (wireKey === undefined) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(wireKey);
	} catch {
		return undefined;
	}
	return Array.isArray(parsed) && typeof parsed[3] === "string" ? parsed[3] : undefined;
}

/**
 * Every endpoint a request on `model` reaches: one per Kimi Code API format, since a setting chooses that format per
 * request and the format chooses the wire, which carries its own base URL. A reroute of the configured route (another
 * base URL) is in none of them.
 */
function sendableEndpoints(model: Model): Set<string> {
	const endpoints = new Set<string>();
	for (const kimiApiFormat of KIMI_API_FORMATS) {
		endpoints.add(endpointUrlWithoutCredentials(wireModel(model, { kimiApiFormat }).baseUrl));
	}
	return endpoints;
}

/**
 * Whether `turn` is a reply of `model`'s route, for a reader that decides what this route's next request may recover
 * from (an overflow, a 413, a promotion). A turn records the API its request went out on, the wire API (a wrapper
 * transport's inner API, as Kimi Code's Anthropic format, Factory Droid's route or GitLab Duo's upstream sends it),
 * not the catalog API of the model, so `turn.api` cannot name the route. The session stamps a main reply with the
 * route it went out on (`servingRouteKey`: the model's API and routed selector) and with the wire that request
 * reached (`promptCacheModelKey`: provider, id, wire API and endpoint).
 *
 * A stamped turn is `model`'s when the route key is `model`'s and the endpoint its own stamp names is one `model`
 * reaches ({@link sendableEndpoints}): a request the host sent to another base URL answered another route, whatever
 * its selector says, while a Kimi Code format changed between the reply and this check moves only the wire. The
 * endpoint is read from the turn, never recomputed, so no live setting moves it.
 *
 * Older turns carry less. One stamped before the route key is `model`'s when the wire key is the one `model`'s next
 * request goes out under, read as the live format `kimiApiFormat` writes it. One stamped before both (or a request
 * that never went out) is `model`'s by provider and model id.
 */
export function isTurnOnRoute(
	turn: RouteTurn,
	model: Model,
	kimiApiFormat: SimpleStreamOptions["kimiApiFormat"],
): boolean {
	if (turn.servingRouteKey !== undefined) {
		if (turn.servingRouteKey !== servingRouteKey(model)) return false;
		const endpoint = stampedEndpoint(turn.promptCacheModelKey);
		return endpoint === undefined || sendableEndpoints(model).has(endpoint);
	}
	if (turn.promptCacheModelKey !== undefined) {
		return turn.promptCacheModelKey === promptCacheModelKey(model, kimiApiFormat);
	}
	return turn.provider === model.provider && turn.model === model.id;
}

/**
 * {@link isTurnOnRoute} for a reader that lets the turn's own usage stand for `model`'s next request (the context
 * figure `contextFitsModel` anchors on). Such a reader needs the request itself to match, not only its route: a
 * stamped turn counts only when its wire key is the key the next request goes out under, so a turn from another
 * endpoint, or one sent in another Kimi Code format than the session now sends, prices nothing here. A turn with
 * neither key is `model`'s only on `model`'s own API ({@link isSameModelTurn}), as such readers judged it before the
 * stamps, so a pre-stamp turn of another API of the model never describes this route's request.
 */
export function isTurnOnRouteOrOwnApi(
	turn: RouteTurn,
	model: Model,
	kimiApiFormat: SimpleStreamOptions["kimiApiFormat"],
): boolean {
	if (turn.promptCacheModelKey !== undefined) {
		return (
			turn.promptCacheModelKey === promptCacheModelKey(model, kimiApiFormat) &&
			isTurnOnRoute(turn, model, kimiApiFormat)
		);
	}
	if (turn.servingRouteKey !== undefined) return turn.servingRouteKey === servingRouteKey(model);
	return isSameModelTurn(turn, model);
}
