// Planted: a new route-hook agent in a file the census does not list, plain and session (through an optional call).
declare const agent: { setRouteHook(hook: () => void): void };
declare const sessionAgent: { setSessionRouteHook(hook: (() => void) | undefined): void } | undefined;

agent.setRouteHook(() => undefined);
sessionAgent?.setSessionRouteHook(undefined);
