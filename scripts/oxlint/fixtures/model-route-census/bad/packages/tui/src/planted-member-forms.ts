// Planted: route-hook calls through an optional member, a computed member, `.call`, `.apply` and `.bind`, in a file
// the census does not list.
declare const agent: { setRouteHook(hook: (() => void) | undefined): void } | undefined;
declare const other: { setRouteHook(hook: (() => void) | undefined): void };

agent?.setRouteHook(undefined);
other["setRouteHook"](undefined);
other.setRouteHook.call(other, undefined);
other.setRouteHook.apply(other, [undefined]);
other.setRouteHook.bind(other)(undefined);
