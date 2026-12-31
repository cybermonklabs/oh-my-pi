/**
 * Helper for wiring the `sendMessage` action of {@link ExtensionAPI}, shared by the
 * interactive UI, ACP and `initializeExtensions` (print, RPC and subagents).
 */
import type { AgentSession } from "../../session/agent-session";
import { type CustomMessagePayload, normalizeCustomMessagePayload, withdrawalTagOf } from "../../session/messages";
import { UsageRefusedRunError } from "../../session/turn-recovery";
import type { ExtensionSendQueue } from "./send-queue";
import type { SendMessageHandler } from "./types";

/**
 * Hands an extension's message to `session`. The send says whether the session holds the message, not whether a
 * model answered it: a turn whose run the usage refusal ended recorded the message, so that refusal resolves the send
 * (`true`: its run started), and the run's `agent_end` carries the stop. A refusal before any run rejects as before.
 */
export async function sendExtensionMessage(
	session: AgentSession,
	message: Parameters<AgentSession["sendCustomMessage"]>[0],
	options: Parameters<AgentSession["sendCustomMessage"]>[1],
): Promise<boolean> {
	try {
		return await session.sendCustomMessage(message, options);
	} catch (error) {
		if (error instanceof UsageRefusedRunError) return true;
		throw error;
	}
}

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
