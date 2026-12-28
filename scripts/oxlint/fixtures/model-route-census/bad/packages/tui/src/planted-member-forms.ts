// Planted: route-hook calls through an optional member, a computed member, `.call`, `.apply` and `.bind`, a callee
// wrapped in `!`, `as T` and a comma expression, and a template key, in a file the census does not list.
declare const agent: { setRouteHook(hook: (() => void) | undefined): void } | undefined;
declare const other: { setRouteHook(hook: (() => void) | undefined): void };

agent?.setRouteHook(undefined);
other["setRouteHook"](undefined);
other.setRouteHook.call(other, undefined);
other.setRouteHook.apply(other, [undefined]);
other.setRouteHook.bind(other)(undefined);
other.setRouteHook!(undefined);
(other.setRouteHook as (hook: undefined) => void)(undefined);
(0, other.setRouteHook)(undefined);
other[`setRouteHook`](undefined);
