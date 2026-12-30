import type { Model } from "@oh-my-pi/pi-ai";
import { streamSimple } from "@oh-my-pi/pi-ai";
import { completeSimple as complete } from "@oh-my-pi/pi-ai";
import { type Context, generateImage } from "@oh-my-pi/pi-ai";
import { synthesizeSpeech } from "@oh-my-pi/pi-ai/speech";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses.js";
import { guardModelRequest } from "@oh-my-pi/pi-ai/model-call-guard";
import { agentLoop } from "@oh-my-pi/pi-agent-core";

export type Planted = [Model, Context];
export const planted = [
	streamSimple,
	complete,
	generateImage,
	synthesizeSpeech,
	streamAnthropic,
	streamOpenAIResponses,
	guardModelRequest,
	agentLoop,
];
