import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";

/**
 * Whether the same request can succeed when sent again, after the model call that `message` ended with an error:
 * the failure is transient (a lost connection, an overloaded or unavailable service), not a bad request, a
 * refusal, or a billing cap (no credit, or a plan with no allowance for the model) that no wait clears.
 * RPC mode reports this as the `retryable` of a failed prompt, ACP mode as the `retryable` of its error.
 */
export function isRetryableFailure(message: AssistantMessage): boolean {
	const errorId = AIError.classifyMessage({
		api: message.api,
		provider: message.provider,
		model: message.model,
		errorId: message.errorId,
		errorMessage: message.errorMessage,
		errorClassificationMessage: message.errorClassificationMessage,
		errorStatus: message.errorStatus,
		errorRequiresCompaction: message.errorRequiresCompaction,
	});
	return (
		AIError.is(errorId, AIError.Flag.Transient) &&
		!AIError.isBillingCapUsageLimit(message.errorStatus, message.errorMessage)
	);
}
