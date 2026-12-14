import type { Api, DispatchHold, FetchImpl, Model } from "@oh-my-pi/pi-ai";
import { assertModelCallAllowed } from "@oh-my-pi/pi-ai/model-call-guard";
import { dispatchPreparedWhenOpen } from "@oh-my-pi/pi-ai/utils/dispatch-hold";
import { markFinalStep } from "@oh-my-pi/pi-utils";

/**
 * `fetchImpl` behind an instance's dispatch hold: every attempt waits on it,
 * including each one a retry loop makes, and that attempt's own signal ends
 * the wait. The fetch call is the send itself, so it runs in the same step as
 * the hold's last check. Without a hold, `fetchImpl` is returned unchanged.
 *
 * `model` is the model the request calls. A POST reads its model-call guards
 * in that same step, after the hold: the caller's read before the attempt
 * (`guardedRequestUrl`) comes before the wait, and a refusal recorded during
 * it (an OpenAI `cyber_policy` refusal another call met) must hold the send.
 * A held send is not made and rejects with `ModelCallRefusedError`.
 *
 * The result is the request's final step: a credential list on the request
 * runs after the hold, so a later send carries the key read after the wait,
 * and a binding above it only attaches its entry.
 */
export function fetchBehindHold(fetchImpl: FetchImpl, hold: DispatchHold | undefined, model: Model<Api>): FetchImpl {
	if (!hold) return fetchImpl;
	return markFinalStep((input, init) => {
		const method = init?.method ?? (input instanceof Request ? input.method : "GET");
		return dispatchPreparedWhenOpen(hold, input, init, fetchImpl, {
			guard: () => {
				if (method === "POST") assertModelCallAllowed(model);
			},
		});
	});
}
