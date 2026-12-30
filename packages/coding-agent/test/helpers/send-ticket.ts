import type { streamSimple } from "@oh-my-pi/pi-ai";
import type { MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { dispatchWhenOpen } from "@oh-my-pi/pi-ai/utils/dispatch-hold";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { SessionSender } from "@oh-my-pi/pi-coding-agent/session/provider-send";
import type {
	SessionRequestPath,
	SessionRequestTicket,
} from "@oh-my-pi/pi-coding-agent/session/session-request-census";

/**
 * A request builder's ticket of `path` from a sender whose conversation never moves: what a test that sends without a
 * session passes to the send point, which checks it as it checks a session's.
 */
export function sessionlessTicket(path: SessionRequestPath = "replan-title"): SessionRequestTicket {
	return new SessionSender(() => {}).issue(path, { staleMarks: 0, generation: 0, leafId: null, branchVersion: 0 });
}

/**
 * `model`'s stream behind a provider transport's last step: it asks the request's dispatch hold and reads its probe in
 * the step that sends ({@link dispatchWhenOpen}), where the send point checks the request's ticket, and `model` records
 * the call only when the request goes out. A test spies `streamSimple` with it to put a mock provider under the send
 * point.
 */
export function atTheWire(model: MockModel): typeof streamSimple {
	return (streamModel, context, options) => {
		const out = new AssistantMessageEventStream();
		dispatchWhenOpen(options?.beforeDispatch, options?.signal, () => model.stream(streamModel, context, options))
			.then(async inner => {
				for await (const event of inner) out.push(event);
				out.end(await inner.result());
			})
			.catch(error => out.fail(error));
		return out;
	};
}
