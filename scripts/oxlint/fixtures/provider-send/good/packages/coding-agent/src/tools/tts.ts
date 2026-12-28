import type { SendTicket } from "../session/provider-send";
import * as send from "../session/provider-send";

export function speak(): SendTicket {
	return send.noConversation(`tts`);
}
