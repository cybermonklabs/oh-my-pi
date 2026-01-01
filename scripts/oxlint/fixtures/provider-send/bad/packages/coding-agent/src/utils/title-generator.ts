import {
	type Api,
	type AssistantMessage,
	completeSimple,
	type Message,
	type Model,
	retryTransientCompletion,
} from "@oh-my-pi/pi-ai";

export const plantedExistingSend = completeSimple;
export const kept = retryTransientCompletion;
export type Kept = [Api, AssistantMessage, Message, Model];
