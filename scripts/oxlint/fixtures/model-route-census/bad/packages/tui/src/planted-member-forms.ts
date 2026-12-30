// Planted, in a file the census does not list: route-hook calls through an optional member, a computed member, `.call`,
// `.apply` and `.bind`, a callee in `!`, `as T` or a comma expression (also before `.call` and `.bind`), a template key.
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
(0, other.setRouteHook).call(other, undefined);
(0, other.setRouteHook).bind(other);
