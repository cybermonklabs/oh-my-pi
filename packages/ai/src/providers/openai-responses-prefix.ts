import type { ReadonlyValue } from "@oh-my-pi/pi-utils/readonly-value";
import type { OpenAIEffortControlState } from "./openai-configuration-update";
import type { ResponseCreateParamsStreaming, ResponseTextConfig, Tool } from "./openai-responses-wire";

/** The request fields and effort transitions held through one compaction epoch. */
export interface OpenAIResponsesPrefix {
	tools?: Tool[];
	/** Internal tool names, aligned with the wire declarations. */
	toolNames: string[];
	reasoning?: ResponseCreateParamsStreaming["reasoning"] & ({ effort?: string } | { enabled: false });
	textFormat?: ResponseTextConfig["format"];
	effort?: OpenAIEffortControlState;
}

/** The main session supplies its current model's record and stores accepted changes. */
export interface OpenAIResponsesPrefixStore {
	readonly previous: ReadonlyValue<OpenAIResponsesPrefix> | undefined;
	/** The model keeps its leading developer items: the request is built with them and sends them once. */
	readonly keepsSystemPrompt: boolean;
	readonly startsFreshChain?: boolean;
	/** Omit previous-chain reasoning and policy notices through this request's history boundary. */
	readonly reasoningCutoff?: number;
	/** Labels accepted responses so the next request never replays another chain's reasoning. */
	readonly reasoningEpoch?: string;
	record(prefix: ReadonlyValue<OpenAIResponsesPrefix>): void;
	/**
	 * Keep the leading developer items an accepted full main request sent, any request that keeps no prefix
	 * included, with `built`, the same items before any payload hook.
	 */
	recordSystemPrompt(sent: string[], built: string[]): void;
}
