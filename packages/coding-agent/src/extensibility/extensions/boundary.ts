import { isHistoryGuardFailure } from "../../session/session-history-error";
import type { EventBus } from "../../utils/event-bus";

/**
 * The one boundary every function extension code hands to core passes: a registration (a handler, a command, a
 * shortcut, a tool, a renderer, a fallback, a transcript presenter) or an argument of an API call (a `ctx.ui` factory
 * or listener, a timer callback, a `newSession` setup, a compaction callback, an event-bus listener). Core wraps it
 * once, where it receives it ({@link bindExtensionFunction}), and stores and calls only the wrapped function.
 */

/** Where a history-guard failure an extension function let escape goes: its session manager's ledger. */
export interface ExtensionFailureRecorder {
	/**
	 * Records `error` where it is a history-guard failure (`SessionManager.recordExtensionHistoryFailure`). Set by the
	 * runner once it exists; core calls no extension function before then.
	 */
	recordExtensionFailure?: (error: unknown) => void;
}

declare const extensionBoundBrand: unique symbol;

/** A function extension code handed to core, wrapped at the boundary ({@link bindExtensionFunction}). */
export type ExtensionBound<F> = F & { readonly [extensionBoundBrand]: true };

const boundFunctions = new WeakSet<object>();

/** Whether `fn` is a function {@link bindExtensionFunction} made. */
export function isExtensionBound(fn: unknown): boolean {
	return typeof fn === "function" && boundFunctions.has(fn);
}

/**
 * Wraps `fn`, a function extension code hands to core. The wrapper observes what `fn` does whenever it settles: a
 * synchronous throw, or a returned promise's rejection however late, also after a race or a timeout stopped core
 * waiting for it, and hands a history-guard failure in it to `recorder`. The throw or the promise goes on to the caller
 * unchanged. `receiver` is the `this` `fn` ran with where core called it as a method of the object it came on.
 */
export function bindExtensionFunction<F extends (...args: never[]) => unknown>(
	fn: F,
	recorder: ExtensionFailureRecorder,
	receiver?: object,
): ExtensionBound<F> {
	if (boundFunctions.has(fn)) return fn as ExtensionBound<F>;
	const bound = function (this: unknown, ...args: Parameters<F>): ReturnType<F> {
		let result: unknown;
		try {
			result = Reflect.apply(fn, receiver ?? this, args);
		} catch (error) {
			recorder.recordExtensionFailure?.(error);
			throw error;
		}
		if (result instanceof Promise) {
			result.then(undefined, (error: unknown) => recorder.recordExtensionFailure?.(error));
		}
		return result as ReturnType<F>;
	};
	boundFunctions.add(bound);
	return bound as unknown as ExtensionBound<F>;
}

/** {@link bindExtensionFunction} for an optional function. */
export function bindOptionalExtensionFunction<F extends (...args: never[]) => unknown>(
	fn: F | undefined,
	recorder: ExtensionFailureRecorder,
	receiver?: object,
): ExtensionBound<F> | undefined {
	return fn === undefined ? undefined : bindExtensionFunction(fn, recorder, receiver);
}

const boundObjects = new WeakMap<object, object>();

/**
 * `object`, which extension code made and core calls (a component a factory returns, an autocomplete provider), as
 * core keeps it: a proxy whose function members run on `object` through the boundary ({@link bindExtensionFunction}),
 * and whose other members are read from and written to `object`. One proxy per object.
 */
export function bindExtensionObject<T>(object: T, recorder: ExtensionFailureRecorder): T {
	if (typeof object !== "object" || object === null) return object;
	const cached = boundObjects.get(object);
	if (cached) return cached as T;
	const members = new Map<PropertyKey, { member: unknown; bound: unknown }>();
	const proxy = new Proxy(object, {
		get: (target, prop) => {
			const value: unknown = Reflect.get(target, prop, target);
			if (typeof value !== "function" || prop === "constructor") return value;
			const known = members.get(prop);
			if (known?.member === value) return known.bound;
			const bound = bindExtensionFunction(value as (...args: never[]) => unknown, recorder, target);
			members.set(prop, { member: value, bound });
			return bound;
		},
		set: (target, prop, value) => Reflect.set(target, prop, value, target),
	});
	boundObjects.set(object, proxy);
	boundObjects.set(proxy, proxy);
	return proxy;
}

/**
 * `factory`, an extension function whose result core calls (a `ctx.ui.custom` or widget factory, a message renderer),
 * bound ({@link bindExtensionFunction}), with the object it returns, or its promise resolves to, bound too
 * ({@link bindExtensionObject}).
 */
export function bindExtensionFactory<F extends (...args: never[]) => unknown>(
	factory: F,
	recorder: ExtensionFailureRecorder,
	receiver?: object,
): ExtensionBound<F> {
	if (boundFunctions.has(factory)) return factory as ExtensionBound<F>;
	const bound = bindExtensionFunction(factory, recorder, receiver);
	const wrapped = function (this: unknown, ...args: Parameters<F>): unknown {
		const result: unknown = Reflect.apply(bound, this, args);
		if (result instanceof Promise) return result.then(made => bindExtensionObject(made, recorder));
		return bindExtensionObject(result, recorder);
	};
	boundFunctions.add(wrapped);
	return wrapped as unknown as ExtensionBound<F>;
}

/** {@link bindExtensionFactory} for an optional factory. */
export function bindOptionalExtensionFactory<F extends (...args: never[]) => unknown>(
	factory: F | undefined,
	recorder: ExtensionFailureRecorder,
): ExtensionBound<F> | undefined {
	return factory === undefined ? undefined : bindExtensionFactory(factory, recorder);
}

/**
 * An object that inherits `base` and has `members` as its own: they are defined, not assigned, so they shadow a
 * member `base` holds read-only (a frozen no-op UI context).
 */
export function overlay<T extends object>(base: T, members: Partial<T>): T {
	const descriptors: PropertyDescriptorMap = {};
	for (const [key, value] of Object.entries(members)) {
		descriptors[key] = { value, writable: true, enumerable: true, configurable: true };
	}
	return Object.create(base, descriptors) as T;
}

/** `options` an extension hands to core with every function among its own members bound ({@link bindExtensionFunction}). */
export function bindExtensionOptions<T extends object>(
	options: T | undefined,
	recorder: ExtensionFailureRecorder,
): T | undefined {
	if (options === undefined) return undefined;
	let bound: Record<PropertyKey, unknown> | undefined;
	for (const [key, value] of Object.entries(options)) {
		if (typeof value !== "function") continue;
		bound ??= { ...(options as Record<PropertyKey, unknown>) };
		bound[key] = bindExtensionFunction(value as (...args: never[]) => unknown, recorder);
	}
	return (bound as T | undefined) ?? options;
}

/** Members of a tool definition that return a component core renders ({@link bindExtensionFactory}). */
const componentFactoryMembers: ReadonlySet<PropertyKey> = new Set(["renderCall", "renderResult"]);

/**
 * `object` (a tool definition, a custom command) as core keeps it: every function it has below `Object.prototype` is
 * bound ({@link bindExtensionFunction}, or {@link bindExtensionFactory} for a renderer) with `object` as its receiver,
 * and every other member is read from `object`.
 */
export function bindExtensionMembers<T extends object>(object: T, recorder: ExtensionFailureRecorder): T {
	const bound: PropertyDescriptorMap = {};
	for (let proto: object | null = object; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
		for (const key of Reflect.ownKeys(proto)) {
			if (key === "constructor" || Object.hasOwn(bound, key)) continue;
			const value: unknown = Reflect.get(object, key);
			if (typeof value !== "function") continue;
			const member = value as (...args: never[]) => unknown;
			bound[key] = {
				value: componentFactoryMembers.has(key)
					? bindExtensionFactory(member, recorder, object)
					: bindExtensionFunction(member, recorder, object),
				enumerable: Object.getOwnPropertyDescriptor(proto, key)?.enumerable ?? false,
				writable: true,
				configurable: true,
			};
		}
	}
	return Object.create(object, bound) as T;
}

/**
 * The event bus an extension sees: `bus` with every listener the extension subscribes bound
 * ({@link bindExtensionFunction}). The bus calls a listener without awaiting it, so an ordinary rejection a listener
 * returns stays as unhandled as it was; only a history-guard failure is the boundary's.
 */
export function extensionEventBus(bus: EventBus, recorder: ExtensionFailureRecorder): EventBus {
	return Object.create(bus, {
		on: {
			value: (channel: string, handler: (data: unknown) => void): (() => void) => {
				const bound = bindExtensionFunction(handler, recorder);
				return bus.on(channel, data => {
					const result: unknown = bound(data);
					if (result instanceof Promise) {
						void result.catch((error: unknown) => {
							if (!isHistoryGuardFailure(error)) throw error;
						});
					}
				});
			},
		},
		watchListeners: {
			value: (channel: string, onChange: (present: boolean) => void): (() => void) =>
				bus.watchListeners(channel, bindExtensionFunction(onChange, recorder)),
		},
	}) as EventBus;
}
