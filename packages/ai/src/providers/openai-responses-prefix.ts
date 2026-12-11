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
	/**
	 * The leading developer items: as built for a request, as sent when recorded. The session keeps them apart
	 * from these fields, and a record from a delta request, which sends none, has none.
	 */
	systemPrompt?: string[];
}

/** The main session supplies its current model's record and stores accepted changes. */
export interface OpenAIResponsesPrefixStore {
	previous: OpenAIResponsesPrefix | undefined;
	record(prefix: OpenAIResponsesPrefix): void;
}
