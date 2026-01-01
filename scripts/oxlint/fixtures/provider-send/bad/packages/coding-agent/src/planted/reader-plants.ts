import { completeSimple as quietComplete } from "@oh-my-pi/pi-ai";
import * as piAiStream from "@oh-my-pi/pi-ai/stream";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { instrumentedCompleteSimple } from "@oh-my-pi/pi-agent-core";
import { completeSimple as relativeComplete } from "../../../ai/src/stream";
import { callConfiguredCompletion } from "@oh-my-pi/pi-mnemopi/core/local-llm";

const { transcribeAudio } = await import("@oh-my-pi/pi-ai/transcription");

export const plantedNew = [
	quietComplete,
	piAiStream,
	streamAnthropic,
	transcribeAudio,
	relativeComplete,
	callConfiguredCompletion,
];

export function plantedCall(model: never, context: never, options: never) {
	return instrumentedCompleteSimple(model, context, options, {});
}
