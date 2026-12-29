import type { Api, AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { applyFinalizeResult } from "@oh-my-pi/pi-ai/providers/assistant-stream";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { createAssistantMessage } from "./agent-session-setup";

/**
 * The stream of a request to `model`: refused with an HTTP 429 that states a wait of `retryAfterS` (`null`: states
 * none), else answered. `written` is what the model wrote before the refusal.
 */
export function refusedOrAnswered(
	model: Model<Api>,
	retryAfterS: number | null | undefined,
	written: AssistantMessage["content"] = [],
): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	const message = {
		...createAssistantMessage(`Answered on ${model.id}`),
		api: model.api,
		provider: model.provider,
		model: model.id,
	};
	if (retryAfterS === undefined) {
		stream.push({ type: "done", reason: "stop", message });
		return stream;
	}
	const body = JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "Too many requests" } });
	const refusal = Object.assign(new Error(`429 ${body}`), {
		status: 429,
		headers: retryAfterS === null ? {} : { "retry-after": String(retryAfterS) },
	});
	void AIError.finalize(refusal, { api: model.api, provider: model.provider, model: model.id }).then(result => {
		const failed = { ...message, content: written };
		applyFinalizeResult(failed, result);
		stream.push({ type: "error", reason: "error", error: failed });
	});
	return stream;
}
