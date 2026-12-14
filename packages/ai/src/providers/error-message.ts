import { isCredentialFailure } from "@oh-my-pi/pi-utils";
import { credentialUnavailableField } from "../error/finalize";
import { classify } from "../error/flags";
import type { Api, Model } from "../types";

/**
 * A provider's error message for `err`. A credential preparation failure also
 * carries its classification, so the message keeps the bit that stops its
 * provider-layer retries, and `credentialUnavailable` when no send of the call
 * went out; any other error gets a message with its text only.
 */
export function createProviderErrorMessage(model: Model<Api>, err: unknown) {
	const errorMessage = err instanceof Error ? err.message : String(err);
	return {
		role: "assistant" as const,
		content: [],
		errorMessage,
		...(isCredentialFailure(err) ? { errorId: classify(err) } : {}),
		...credentialUnavailableField(err),
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error" as const,
		timestamp: Date.now(),
	};
}
