// The census's advisors: one route-hook call, no gate.
declare const advisorAgent: { setRouteHook(hook: () => void, onRouteChange: () => void): void };

advisorAgent.setRouteHook(
	() => undefined,
	() => undefined,
);
