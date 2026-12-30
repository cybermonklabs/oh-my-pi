import { modelKind } from "@oh-my-pi/pi-catalog/types";
import * as AIError from "./error";
import type { Model } from "./types";

/** The model fields the walk reads; a hand-built model may carry no identity. */
type RouteFamily = Partial<Pick<Model, "identity" | "api">> & Pick<Model, "kind">;

/**
 * Whether a request OpenAI refused with `cyber_policy` may meet OpenAI again on `model`: an OpenAI model, whichever
 * provider serves it, or a chat model whose family the catalog cannot tell (a gateway's alias). A web search engine
 * and an on-device model have no family in the catalog either, but never reach OpenAI.
 */
export function refusalSkipsRoute(model: RouteFamily): boolean {
	const family = model.identity?.class;
	if (family === "openai") return true;
	if (family !== undefined && family !== "unknown") return false;
	return modelKind(model) !== "search" && model.api !== "local-inference";
}

/**
 * One request's walk through its candidate models. After OpenAI refused the request with `cyber_policy`, the walk skips
 * every further model that may be OpenAI's ({@link refusalSkipsRoute}): each copy adds a refusal to the organization's
 * record. A new request walks with a new object.
 */
export class RefusalWalk {
	#refused = false;

	/**
	 * Notes how one attempt on `model` failed (a thrown error, or a failed reply). Returns whether it is OpenAI's
	 * `cyber_policy` refusal; another family's error that mentions the code is none.
	 */
	note(model: RouteFamily, outcome: unknown): boolean {
		if (!refusalSkipsRoute(model) || !AIError.isCyberPolicyRefusal(outcome)) return false;
		this.#refused = true;
		return true;
	}

	/** Whether this walk passes over `model`. */
	skips(model: RouteFamily): boolean {
		return this.#refused && refusalSkipsRoute(model);
	}
}
