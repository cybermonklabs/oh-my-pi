/**
 * Helpers for wiring the `sendMessage` and `sendUserMessage` actions of {@link ExtensionAPI}, shared by the
 * interactive UI, ACP and `initializeExtensions` (print, RPC and subagents).
 */
import type { AgentSession } from "../../session/agent-session";
import { captureInputLifetime, extensionInputFor, runWithExtensionInput } from "../../session/input-lifetime";
import { type CustomMessagePayload, normalizeCustomMessagePayload, withdrawalTagOf } from "../../session/messages";
import type { ExtensionSendQueue } from "./send-queue";
import type { SendMessageHandler } from "./types";

/**
 * Runs `send` through `sends`, owned by the input whose hook makes it. The session binds such a send to that input when
 * the send reaches it ({@link captureInputLifetime}), but one that `sends` holds reaches it only when the hold ends. A
 * selection change that the send was made during can have rolled back by then, and the rollback must refuse the send:
 * so a held send takes its binding here, at the call.
 */
export function dispatchInputSend<R>(
	session: AgentSession,
	sends: ExtensionSendQueue,
	send: () => Promise<R>,
): Promise<R> {
	const input = sends.holding ? extensionInputFor(session.sessionManager) : undefined;
	if (!input) return sends.dispatch(send);
	const bound = captureInputLifetime(session.sessionManager, input.isCurrent);
	return sends.dispatch(() => runWithExtensionInput(bound, send));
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
	if (tag === undefined) return dispatchInputSend(session, sends, () => send(options));
	const inputAdmission = session.createQueuedInputAdmission(tag, options?.deliverAs ?? "steer");
	inputAdmission.track();
	// A failed startup or reload rejects the send before the session can finish its admission.
	return dispatchInputSend(session, sends, () => send({ ...options, inputAdmission })).finally(() =>
		inputAdmission.finish(),
	);
}
