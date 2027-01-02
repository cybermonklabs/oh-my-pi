/** How a model's last reply ends a `session/prompt`: the agent's own turn and a side question answer alike. */
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { stripRawHttpRequestDiagnostics } from "@oh-my-pi/pi-ai/utils/http-inspector";
import { toError } from "@oh-my-pi/pi-utils";
import { type PromptResponse, RequestError } from "@oh-my-pi/pi-utils/acp";

/** The fields of a reply that say how it ended. */
type ReplyEnd = Pick<
	AssistantMessage,
	| "provider"
	| "model"
	| "stopReason"
	| "stopDetails"
	| "errorMessage"
	| "errorStatus"
	| "errorId"
	| "errorInternal"
	| "errorFromAgentLoop"
	| "heldByModelCallGuard"
>;

/** The stop reason a prompt answers with after `reply`, or the error it fails with. */
export function replyOutcome(reply: ReplyEnd | undefined): PromptResponse["stopReason"] | RequestError {
	switch (reply?.stopReason) {
		case "aborted":
			return "cancelled";
		case "length":
			return "max_tokens";
		case "error": {
			const { errorMessage = "", stopDetails, heldByModelCallGuard } = reply;
			// A refused connection is a transport failure, not a model refusal, and a held call reached no model.
			if (
				!heldByModelCallGuard &&
				(stopDetails?.type === "refusal" ||
					stopDetails?.type === "sensitive" ||
					/content[_ ]?filter|\brefusal\b/i.test(errorMessage) ||
					(/\brefused\b/i.test(errorMessage) &&
						!AIError.is(reply.errorId ?? AIError.classify(errorMessage), AIError.Flag.Transient)))
			) {
				return "refusal";
			}
			if (reply.errorFromAgentLoop) {
				return "end_turn";
			}
			const failure = reply.errorInternal ? "Agent run failed" : "Provider request failed";
			return RequestError.internalError(
				{
					provider: reply.provider,
					model: reply.model,
					httpStatus: reply.errorStatus,
				},
				errorMessage ? `${failure}: ${stripRawHttpRequestDiagnostics(errorMessage)}` : failure,
			);
		}
		default:
			return "end_turn";
	}
}

/** What a model call that threw counts as: the fields the agent loop writes on its own reply for such a throw. */
export function thrownReply(model: Model, error: unknown): ReplyEnd {
	const errorStatus = AIError.status(error);
	const errorId = AIError.classify(error, model.api) || undefined;
	return {
		provider: model.provider,
		model: model.id,
		stopReason: "error",
		errorMessage: toError(error).message,
		errorStatus,
		errorId,
		errorInternal: errorStatus === undefined && errorId === undefined,
	};
}
