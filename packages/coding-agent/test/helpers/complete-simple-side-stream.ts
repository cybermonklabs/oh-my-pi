import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { GuardedStreamFn } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";

/**
 * A session `sideStreamFn` that answers each side request (compaction included) from `ai.completeSimple`,
 * so tests stubbing `completeSimple` also drive requests the session routes through its side transport.
 */
export const completeSimpleSideStream: StreamFn = async (model, context, options) => {
	const message = await ai.completeSimple(model, context, options);
	const stream = new AssistantMessageEventStream();
	stream.push(
		message.stopReason === "error" || message.stopReason === "aborted"
			? { type: "error", reason: message.stopReason, error: message }
			: { type: "done", reason: message.stopReason, message },
	);
	return stream;
};

/**
 * The session's guarded side transport for the same tests, wired as production wires `guardedSideStreamFn`: a request
 * under a remote compaction attempt's send policy is admitted as its send goes out (here the stubbed
 * `ai.completeSimple`, which stands for the send), then answered as {@link completeSimpleSideStream} answers it.
 */
export const guardedCompleteSimpleSideStream: GuardedStreamFn = async (policy, model, context, options) => {
	policy.admit();
	return completeSimpleSideStream(model, context, options);
};
