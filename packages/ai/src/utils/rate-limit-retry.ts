import { getCustomApi } from "../api-registry";
import type { Api, Model } from "../types";

/**
 * Whether `streamSimple` can be told not to retry an HTTP 429 for this model.
 * A caller may only owe that provider's retries to a later pass when the first
 * call actually skipped them. Pi-native dispatch resolves a different model
 * at its gateway, so the local model cannot establish that capability.
 */
export function supportsRateLimitRetryControl(model: Model<Api>): boolean {
	if (model.transport === "pi-native" || getCustomApi(model.api)) return false;
	if (model.provider === "gitlab-duo") return true;
	return (
		model.api === "anthropic-messages" ||
		model.api === "openai-completions" ||
		model.api === "openai-responses" ||
		model.api === "azure-openai-responses"
	);
}
