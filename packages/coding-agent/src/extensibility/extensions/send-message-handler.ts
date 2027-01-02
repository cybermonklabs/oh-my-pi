/**
 * Helper for wiring the `sendMessage` action of {@link ExtensionAPI}, shared by the
 * interactive UI, ACP and `initializeExtensions` (print, RPC and subagents).
 */
import type { AgentSession } from "../../session/agent-session";
import { type CustomMessagePayload, normalizeCustomMessagePayload, withdrawalTagOf } from "../../session/messages";
import type { ExtensionSendQueue } from "./send-queue";
import type { SendMessageHandler } from "./types";

/**
 * Runs `send`, which hands an extension's message to `session` with the options it is given, through `sends`.
 * The session sees a message only once `sends` stops holding it, so the admission of a tagged one starts here:
 * `withdrawQueued` can take it back while startup or a reload still holds it.
 */
export function dispatchSessionMessage<R>(
	session: AgentSession,
	sends: ExtensionSendQueue | undefined,
	message: CustomMessagePayload,
	options: Parameters<SendMessageHandler>[1],
	send: (options: Parameters<AgentSession["sendCustomMessage"]>[1]) => Promise<R>,
): Promise<R> {
	if (!sends) return send(options);
	const tag = sends.holding ? withdrawalTagOf(normalizeCustomMessagePayload(message)) : undefined;
	if (tag === undefined) return sends.dispatch(() => send(options));
	const inputAdmission = session.createQueuedInputAdmission(tag, options?.deliverAs ?? "steer");
	inputAdmission.track();
	// A failed startup or reload rejects the send before the session can finish its admission.
	return sends.dispatch(() => send({ ...options, inputAdmission })).finally(() => inputAdmission.finish());
}
