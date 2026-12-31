import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai";
import { assertModelCallAllowed } from "@oh-my-pi/pi-ai/model-call-guard";
import { dispatchWhenOpen } from "@oh-my-pi/pi-ai/utils/dispatch-hold";

/**
 * The fetch of a client that takes a `fetch` but no `beforeDispatch`: speech, transcription, image and video. Each
 * POST waits out `/pause` and goes out in the step the gate opens; its own signal ends the wait. `model` is asked for
 * again there, because a guard can start to refuse it while the request waits.
 *
 * Every other method reads what a request before the pause already made (a job's state, its output). Held, a poll
 * would run out of time and lose a paid job, and an output's link could expire.
 */
export function pauseHeldFetch(fetchImpl: FetchImpl, model: Model<Api>): FetchImpl {
	return (input, init) => {
		const request = input instanceof Request ? input : undefined;
		if ((init?.method ?? request?.method ?? "GET") !== "POST") return fetchImpl(input, init);
		const signal = init?.signal ?? request?.signal ?? undefined;
		return dispatchWhenOpen(agentPauseGate.userPauseHold(signal), signal, () => {
			assertModelCallAllowed(model);
			return fetchImpl(input, init);
		});
	};
}
