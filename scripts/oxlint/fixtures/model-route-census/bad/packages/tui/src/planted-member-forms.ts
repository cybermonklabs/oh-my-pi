// Planted: route-hook calls through an optional member and a computed member, in a file the census does not list.
declare const agent: { setRouteHook(hook: (() => void) | undefined): void } | undefined;
declare const other: { setRouteHook(hook: (() => void) | undefined): void };

agent?.setRouteHook(undefined);
other["setRouteHook"](undefined);
