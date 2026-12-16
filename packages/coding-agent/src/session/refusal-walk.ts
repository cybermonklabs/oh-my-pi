import type { Model } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { ModelCallRefusedError } from "@oh-my-pi/pi-ai/model-call-guard";
import { modelKind } from "@oh-my-pi/pi-catalog/types";

/** The model fields the refusal skip reads; a hand-built model (a test's, a host's) may carry no identity. */
type RouteFamily = Partial<Pick<Model, "identity" | "api">> & Pick<Model, "kind">;

/**
 * The routes a `cyber_policy` refusal skips for the rest of its request's walk: an OpenAI model, whichever
 * provider serves it, and a chat model whose family the catalog cannot tell (OpenAI's Daybreak models, a
 * gateway's alias names), which could be OpenAI. A model of a known other family proceeds, and so do a web
 * search engine (kind `search`) and an on-device model (api `local-inference`): of no family the catalog
 * tells, they still never reach OpenAI.
 */
export function refusalSkipsRoute(model: RouteFamily): boolean {
	const family = model.identity?.class;
	if (family === "openai") return true;
	if (family !== undefined && family !== "unknown") return false;
	return modelKind(model) !== "search" && model.api !== "local-inference";
}

/** Whether `outcome`, or a cause it wraps (a native compaction failure's, say), is a call a model-call guard held. */
function heldByGuard(outcome: unknown): boolean {
	const seen = new Set<object>();
	let link: unknown = outcome;
	while (link !== null && typeof link === "object" && !seen.has(link)) {
		if (link instanceof ModelCallRefusedError) return true;
		seen.add(link);
		link = "cause" in link ? link.cause : undefined;
	}
	return false;
}

/**
 * One request's candidate walk after OpenAI's `cyber_policy` refusal. The refusal ends the attempt it answers; the
 * same request's walk then skips the remaining OpenAI and unknown-family candidates ({@link refusalSkipsRoute}) and
 * goes on to a candidate of another family, or ends with the refusal when none is left. The state is this object's
 * own: each request walks with a new one, so nothing is kept for a later request or another session.
 */
export class RefusalWalk {
	#refused = false;

	/** Whether OpenAI refused this walk's request with `cyber_policy`. */
	get refused(): boolean {
		return this.#refused;
	}

	/**
	 * Notes the outcome of one attempt on `model` (a thrown error, or a reply that failed): returns whether it is
	 * OpenAI's `cyber_policy` refusal, after which the walk skips the OpenAI and unknown-family candidates. A refusal
	 * names OpenAI's judgment only when an OpenAI or unknown-family model returned it; a call a model-call guard held
	 * sent nothing, so no provider judged it, whatever the guard's reason says.
	 */
	note(model: RouteFamily, outcome: unknown): boolean {
		if (heldByGuard(outcome)) return false;
		if (!refusalSkipsRoute(model) || !AIError.isCyberPolicyRefusal(outcome)) return false;
		this.#refused = true;
		return true;
	}

	/** Whether this walk drops `model`: OpenAI refused it, and `model` is of the OpenAI or an unknown family. */
	skips(model: RouteFamily): boolean {
		return this.#refused && refusalSkipsRoute(model);
	}

	/** Yields each candidate in order, checked as it is reached, unless this walk drops it ({@link skips}). */
	*candidates<T>(candidates: Iterable<T>, modelOf: (candidate: T) => RouteFamily): Generator<T> {
		for (const candidate of candidates) {
			if (!this.skips(modelOf(candidate))) yield candidate;
		}
	}
}
