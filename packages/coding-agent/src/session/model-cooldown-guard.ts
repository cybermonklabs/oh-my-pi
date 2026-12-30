import { addModelCallGuard } from "@oh-my-pi/pi-ai";
import { routedModelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import type { ModelRouter, RouteCandidate, RouteRequest } from "./model-router";

/**
 * Holds, at the process's model-call checkpoint (`addModelCallGuard` in pi-ai), each request of a session to a route
 * that cools: its side requests, tools and advisors, and the direct `completeSimple` calls of an extension. The call
 * ends with an error that names the route, its end and its cause, and sends nothing. The calls of a run carry
 * `StreamOptions.routeChosen` and are not asked about: the router chose their route and looks at it again at each turn
 * boundary.
 *
 * It asks the router: a walk-only cooldown holds nothing, and a guess (`CoolingRoute.estimated`) lets the model through
 * that a run of `request` would go to now. `scope` is the session's model-call scope. Returns the removal.
 */
export function installModelCooldownGuard(
	router: ModelRouter,
	request: () => Omit<RouteRequest<RouteCandidate>, "admits" | "key" | "signal"> | undefined,
	scope: object,
): () => void {
	return addModelCallGuard(
		{
			refuse: model => {
				const cooling = router.cooldown(model);
				if (!cooling) return undefined;
				const asked = cooling.estimated && request();
				if (asked) {
					const answer = router.chooseNow(asked);
					if (answer.kind === "model" && routedModelsAreEqual(answer.candidate.model, model)) return undefined;
				}
				const cause = cooling.cause ? ` (${cooling.cause})` : "";
				return `The route is cooling; no request goes to ${cooling.route} until ${new Date(cooling.untilMs).toISOString()}${cause}.`;
			},
		},
		scope,
	);
}
