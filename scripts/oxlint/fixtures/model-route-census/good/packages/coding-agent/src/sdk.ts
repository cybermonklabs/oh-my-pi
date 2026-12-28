// The census's capture turn: one route-hook call, no gate.
declare const captureAgent: { setRouteHook(hook: () => void): void };
declare const routeHook: (() => void) | undefined;

if (routeHook) captureAgent.setRouteHook(routeHook);
