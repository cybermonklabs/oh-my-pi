// The one file that may import provider entry points, by any form.
import { completeSimple, generateImage, streamSimple } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { prewarmModelConnection } from "@oh-my-pi/pi-ai/providers/connection-prewarm";

export interface SendTicket {
	reason?: string;
}

export function noConversation(reason: string): SendTicket {
	return { reason };
}

export const sendStream = streamSimple;
export const sendComplete = completeSimple;
export const sendImage = generateImage;
export const sendRaw = ai.stream;
export const prewarm = prewarmModelConnection;
export const ticketedStreamFn = (ticket: SendTicket) => ({ ticket, send: streamSimple });
export const ticketedCompleteImpl = (ticket: SendTicket) => ({ ticket, send: completeSimple });
export const sendHold = (ticket: SendTicket) => ({ ticket });
