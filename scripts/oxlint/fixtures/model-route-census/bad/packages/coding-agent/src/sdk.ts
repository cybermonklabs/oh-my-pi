// Planted: a second route-hook call where the census lists one, and a session route hook it does not list.
declare const captureAgent: { setRouteHook(hook: () => void): void };
declare const sideAgent: { setRouteHook(hook: () => void): void };
declare const sessionAgent: { setSessionRouteHook(hook: (() => void) | undefined): void };

captureAgent.setRouteHook(() => undefined);
sideAgent.setRouteHook(() => undefined);
sessionAgent.setSessionRouteHook(undefined);
