/**
 * On-disk record of an assistant turn the provider's classifier refused.
 *
 * A refused turn never becomes a session message: replaying it would feed the
 * classifier its own verdict and the partial output it stopped. `AgentSession`
 * writes this projection as a custom entry instead, which `buildSessionContext`
 * skips, so the refusal stays inspectable in the JSONL without reaching any
 * later request.
 */
import type { AssistantMessage, Usage } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { SessionReducer } from "./session-reducers";

export const PROVIDER_REFUSAL_CUSTOM_TYPE = "provider_refusal";

/** What a refused turn looked like when the provider stopped it. */
export interface ProviderRefusalData {
	api: AssistantMessage["api"];
	provider: string;
	model: string;
	/** `refusal`, or `sensitive` for a safety-filter stop. */
	stopType: string;
	/** Policy category such as `reasoning_extraction`; absent when the provider names none. */
	category?: string;
	explanation?: string;
	errorMessage?: string;
	responseId?: string;
	/** Other models' reasoning blocks the refused request replayed as text. */
	demotedReasoningBlocks?: number;
	usage: Usage;
	/** Request start, ms since epoch. */
	timestamp: number;
	duration?: number;
	ttft?: number;
	/** Output streamed before the refusal, secrets as placeholders like persisted messages. */
	content: AssistantMessage["content"];
}

/**
 * Projects a refused turn for {@link PROVIDER_REFUSAL_CUSTOM_TYPE}. Drops the
 * fallback-credit token and the in-memory credit handle: both are redeemable
 * only for minutes and the handle holds the whole request body.
 */
export function providerRefusalData(message: AssistantMessage): ProviderRefusalData {
	const details = message.stopDetails;
	return {
		api: message.api,
		provider: message.provider,
		model: message.model,
		stopType: details?.type ?? message.stopReason,
		category: details?.category ?? undefined,
		explanation: details?.explanation ?? undefined,
		errorMessage: message.errorMessage,
		responseId: message.responseId,
		demotedReasoningBlocks: message.demotedReasoningBlocks,
		usage: message.usage,
		timestamp: message.timestamp,
		duration: message.duration,
		ttft: message.ttft,
		content: message.content,
	};
}

/** State of {@link demotedReasoningRefusalsReducer}: `provider/id` of each model it found, in the order found. */
interface DemotedReasoningRefusalsState {
	models: string[];
}

/**
 * `provider/id` of the models the branch records a `reasoning_extraction` refusal from, of a request that replayed
 * other models' reasoning as text: the refusal after which a session leaves that reasoning out, so a resumed session,
 * also one read from its newest compaction on, picks the choice back up.
 */
export const demotedReasoningRefusalsReducer: SessionReducer<DemotedReasoningRefusalsState, Set<string>> = {
	id: "core.demoted-reasoning-refusals",
	version: 1,
	scope: "path",
	retains: "the models the branch records a reasoning-extraction refusal of replayed reasoning from",
	init: () => ({ models: [] }),
	step(state, entry) {
		if (entry.type !== "custom" || entry.customType !== PROVIDER_REFUSAL_CUSTOM_TYPE) return;
		const data = entry.data as Partial<ProviderRefusalData> | undefined;
		if (data?.category !== "reasoning_extraction" || (data.demotedReasoningBlocks ?? 0) <= 0) return;
		const model = `${data.provider}/${data.model}`;
		if (!state.models.includes(model)) state.models.push(model);
	},
	read: state => new Set(state.models),
	validate: (state): state is DemotedReasoningRefusalsState =>
		isRecord(state) && Array.isArray(state.models) && state.models.every(model => typeof model === "string"),
};
