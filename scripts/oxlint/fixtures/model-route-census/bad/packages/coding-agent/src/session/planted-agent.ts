// Planted: a new route-hook agent in a file the census does not list.
declare const agent: { setRouteHook(hook: () => void): void };

agent.setRouteHook(() => undefined);
