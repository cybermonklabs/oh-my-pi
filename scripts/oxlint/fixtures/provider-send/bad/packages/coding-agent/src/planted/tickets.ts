import { noConversation as ticketFor } from "../session/provider-send";

export function tickets(key: string) {
	return [
		ticketFor("planted"),
		ticketFor("planted"),
		ticketFor("elsewhere"),
		ticketFor("absent"),
		ticketFor(key),
		ticketFor(),
	];
}

export const deferred = [ticketFor];
