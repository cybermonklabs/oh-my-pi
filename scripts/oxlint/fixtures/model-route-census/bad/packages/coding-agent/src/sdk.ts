// Planted: a second route-hook call where the census lists one.
declare const captureAgent: { setRouteHook(hook: () => void): void };
declare const sideAgent: { setRouteHook(hook: () => void): void };

captureAgent.setRouteHook(() => undefined);
sideAgent.setRouteHook(() => undefined);
