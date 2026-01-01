// The one file that may import provider entry points.
import { completeSimple, streamSimple } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";

export function noConversation(reason: string): { reason: string } {
	return { reason };
}

export const sendStream = streamSimple;
export const sendComplete = completeSimple;
export const sendRaw = ai.stream;
