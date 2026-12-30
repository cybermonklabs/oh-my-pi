/**
 * Helper for wiring the `sendMessage` action of {@link ExtensionAPI}, shared by the
 * interactive UI, ACP and `initializeExtensions` (print, RPC and subagents).
 */
import type { AgentSession } from "../../session/agent-session";
import { type CustomMessagePayload, normalizeCustomMessagePayload, withdrawalTagOf } from "../../session/messages";
import type { ExtensionSendQueue } from "./send-queue";
import type { SendMessageHandler } from "./types";

/**
 * Send an extension's message to `session` through `sends`; see {@link ExtensionAPI.sendMessage}.
 * The session sees a message only once `sends` stops holding it, so the admission of a tagged one
 * starts here: `withdrawQueued` can take it back while startup or a reload still holds it.
 */
export function sendSessionMessage<T>(
	session: AgentSession,
	sends: ExtensionSendQueue | undefined,
	message: CustomMessagePayload<T>,
	options: Parameters<SendMessageHandler>[1],
): Promise<boolean> {
	const tag = sends?.holding ? withdrawalTagOf(normalizeCustomMessagePayload(message)) : undefined;
	if (!sends || tag === undefined) {
		const send = () => session.sendCustomMessage(message, options);
		return sends ? sends.dispatch(send) : send();
	}
	const inputAdmission = session.createQueuedInputAdmission(tag, options?.deliverAs ?? "steer");
	inputAdmission.track();
	const sent = sends.dispatch(async () => {
		if (inputAdmission.withdrawn) return false;
		return session.sendCustomMessage(message, { ...options, inputAdmission });
	});
	// A failed startup or reload rejects the send before the session can finish its admission.
	return sent.finally(() => inputAdmission.finish());
}
