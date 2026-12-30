import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import * as AIError from "../error";
import { transcribeOpenAI, type TranscriptionOptions } from "./openai-transcriptions";
import type { TranscriptionRequest, TranscriptionResult } from "./types";

export * from "./openai-transcriptions";
export * from "./types";

/**
 * Dispatch an audio transcription through the transport selected by the catalog model. It reads no model-call guard
 * itself: a caller that holds model calls reads the guards in the fetch it gives this transport. coding-agent's send
 * point does (`sendTranscription`), so a cooling transcription model holds dictation as it holds every other model
 * call.
 */
export function transcribeAudio(
	model: Model<Api>,
	request: TranscriptionRequest,
	options: TranscriptionOptions,
): Promise<TranscriptionResult> {
	if (model.api === "openai-transcriptions") return transcribeOpenAI(model, request, options);
	throw new AIError.ConfigurationError(`Unsupported transcription API: ${model.api}`);
}
