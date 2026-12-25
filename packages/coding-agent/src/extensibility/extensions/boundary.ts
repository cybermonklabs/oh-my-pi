import { isArkSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { WRAPPED_ORIGINAL } from "@oh-my-pi/pi-tui";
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
	 * runner once it exists; the extension runtime keeps a failure recorded before then until it does.
	 */
	recordExtensionFailure?: (error: unknown) => void;
}

declare const extensionBoundBrand: unique symbol;

/** A function extension code handed to core, wrapped at the boundary ({@link bindExtensionFunction}). */
export type ExtensionBound<F> = F & { readonly [extensionBoundBrand]: true };

const boundFunctions = new WeakSet<object>();

export function isExtensionBound(fn: unknown): boolean {
	return typeof fn === "function" && boundFunctions.has(fn);
}

/**
 * Whether `value` is a function core calls, as opposed to a callable schema (omptype and ArkType schemas are
 * functions), which core reads through its own members and must receive as it is.
 */
function isExtensionMethod(value: unknown): value is (...args: never[]) => unknown {
	return typeof value === "function" && !isArkSchema(value);
}

/** How many calls of extension code are running now, one inside another ({@link observeExtensionCode}). */
let extensionCallDepth = 0;

/**
 * Runs `run` and observes what it does whenever it settles: a synchronous throw, or a returned promise's rejection
 * however late, also after a race or a timeout stopped core waiting for it, and hands a history-guard failure in it to
 * `recorder`. The throw goes on to the caller unchanged, and a returned promise goes on as one that settles as it does:
 * a rejection core drops stays unhandled, and one core awaits reaches it. Core calls a function it holds through this
 * where extension code may have put that function where the boundary could not bind it.
 */
export function observeExtensionFailures<T>(run: () => T, recorder: ExtensionFailureRecorder): T {
	let result: T;
	try {
		result = run();
	} catch (error) {
		recorder.recordExtensionFailure?.(error);
		throw error;
	}
	if (!(result instanceof Promise)) return result;
	return result.then(undefined, (error: unknown) => {
		recorder.recordExtensionFailure?.(error);
		throw error;
	}) as T;
}

/**
 * Runs `run`, extension code core calls, observed ({@link observeExtensionFailures}). Core also reads through this an
 * answer extension code made whose members may be getters (a transcript presenter's answer).
 */
export function observeExtensionCode<T>(run: () => T, recorder: ExtensionFailureRecorder): T {
	extensionCallDepth += 1;
	try {
		return observeExtensionFailures(run, recorder);
	} finally {
		extensionCallDepth -= 1;
	}
}

/**
 * Wraps `fn`, a function extension code hands to core, so that each call is observed
 * ({@link observeExtensionCode}). `receiver` is the `this` `fn` ran with where core called it as a method of the
 * object it came on.
 */
export function bindExtensionFunction<F extends (...args: never[]) => unknown>(
	fn: F,
	recorder: ExtensionFailureRecorder,
	receiver?: object,
): ExtensionBound<F> {
	if (boundFunctions.has(fn)) return fn as ExtensionBound<F>;
	const bound = function (this: unknown, ...args: Parameters<F>): ReturnType<F> {
		return observeExtensionCode(() => Reflect.apply(fn, receiver ?? this, args) as ReturnType<F>, recorder);
	};
	boundFunctions.add(bound);
	Object.defineProperty(bound, WRAPPED_ORIGINAL, { value: fn });
	return bound as unknown as ExtensionBound<F>;
}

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
 * core keeps it. An object whose members core calls can all be redefined is itself, with its interface members and
 * getters wrapped where they are ({@link bindObjectInPlace}), so core, the object's own `this` and anything it hands
 * out (`tui.setFocus(this)`) keep one identity. Any other object (frozen, sealed, or holding a member it cannot
 * redefine) is a proxy whose function members run on it through the boundary and whose getters run on it observed.
 * One binding per object.
 */
export function bindExtensionObject<T>(object: T, recorder: ExtensionFailureRecorder): T {
	if (typeof object !== "object" || object === null) return object;
	const cached = boundObjects.get(object);
	if (cached) return cached as T;
	const target: object = object;
	if (Object.isExtensible(target) && bindObjectInPlace(target, recorder)) {
		boundObjects.set(target, target);
		return object;
	}
	const members = new Map<PropertyKey, { member: unknown; bound: unknown }>();
	// The proxy stands on an empty object, not on `object`: a frozen object's own members would bind the proxy to
	// answer exactly them, and so refuse every wrapped member.
	const proxy = new Proxy(Object.create(null) as object, {
		get: (_stand, prop) => {
			const value: unknown = observeExtensionCode(() => Reflect.get(target, prop, target), recorder);
			if (!isExtensionMethod(value) || prop === "constructor") return value;
			const known = members.get(prop);
			if (known?.member === value) return known.bound;
			const bound = bindInterfaceMember(prop, value, recorder, target);
			members.set(prop, { member: value, bound });
			return bound;
		},
		set: (_stand, prop, value) => {
			if (!Reflect.set(target, prop, value, target)) return false;
			// A function core writes is core's: it reads back the same function.
			if (typeof value === "function") members.set(prop, { member: value, bound: value });
			return true;
		},
		has: (_stand, prop) => Reflect.has(target, prop),
		ownKeys: () => Reflect.ownKeys(target),
		getOwnPropertyDescriptor: (_stand, prop) => {
			const descriptor = Reflect.getOwnPropertyDescriptor(target, prop);
			return descriptor && { ...descriptor, configurable: true };
		},
		defineProperty: (_stand, prop, descriptor) => Reflect.defineProperty(target, prop, descriptor),
		deleteProperty: (_stand, prop) => Reflect.deleteProperty(target, prop),
		getPrototypeOf: () => Reflect.getPrototypeOf(target),
	});
	boundObjects.set(target, proxy);
	boundObjects.set(proxy, proxy);
	return proxy as T;
}

/**
 * Methods core calls on an object extension code made, and never assigns: those of pi-tui's `Component`, `Focusable`
 * and `OverlayFocusOwner` (on a component), `EditorComponent` (on an editor) and `AutocompleteProvider` (on a
 * provider). An object gets a slot for each, held yet or not, so a method extension code assigns after binding is
 * bound too ({@link bindObjectInPlace}).
 */
const componentMethods = [
	"render",
	"describe",
	"debugState",
	"nativeSheet",
	"describeScreen",
	"handleNativeEvent",
	"nativeTrailers",
	"capturesInput",
	"handleInput",
	"invalidate",
	"releaseRenderCaches",
	"setIgnoreTight",
	"dispose",
	"ownsOverlayFocusTarget",
	"setUseTerminalCursor",
];
const editorMethods = [
	"getText",
	"setText",
	"submit",
	"addToHistory",
	"insertTextAtCursor",
	"getExpandedText",
	"setAutocompleteProvider",
	"setPaddingX",
];
const providerMethods = [
	"getSuggestions",
	"applyCompletion",
	"getInlineHint",
	"trySyncSlashCompletion",
	"trySyncModelMentionCompletion",
	"trySyncInlineReplace",
	"getForceFileSuggestions",
	"shouldTriggerFileCompletion",
];
/**
 * Callbacks core assigns on an object extension code made, and reads back (`editor.onEscape === installed`): an
 * editor's (`EditorComponent`'s and those of pi-tui's `Editor` and `CustomEditor`, which an extension editor extends)
 * and a provider's.
 */
const editorCallbacks = [
	"onSubmit",
	"onChange",
	"borderColor",
	"viewportRowsProvider",
	"onAltEnter",
	"onLargePaste",
	"onAutocompleteUpdate",
	"onAutocompleteCancel",
	"onTextAssistApplied",
	"onPredictionAccepted",
	"onPredictionShown",
	"onYank",
	"onVimModeChange",
	"onEscape",
	"onClear",
	"onExit",
	"onDisplayReset",
	"onCycleThinkingLevel",
	"onSetThinkingLevel",
	"onCycleModelForward",
	"onCycleModelBackward",
	"onSelectModel",
	"onSuspend",
	"onSelectModelTemporary",
	"onCopyPrompt",
	"onPasteImage",
	"onPasteImagePath",
	"onPasteTextRaw",
	"onDequeue",
	"onRetry",
	"onCapsLock",
	"onToggleDictation",
	"onLeftAtStart",
	"onFocusAgent",
];
const providerCallbacks = ["onUpdate"];

/** Whether `object`, or its prototype chain below `Object.prototype`, has a method or an accessor named `key`. */
function holdsMember(object: object, key: string): boolean {
	for (let level: object | null = object; level && level !== Object.prototype; level = Object.getPrototypeOf(level)) {
		const descriptor = Object.getOwnPropertyDescriptor(level, key);
		if (descriptor) return descriptor.get !== undefined || typeof descriptor.value === "function";
	}
	return false;
}

/**
 * The methods and callbacks of the interfaces `object` answers, known by the members it holds: `render` for a
 * component, `getText` and `setText` for an editor, `getSuggestions` and `applyCompletion` for a provider.
 */
function interfaceMembers(object: object): { methods: Set<PropertyKey>; callbacks: Set<PropertyKey> } {
	const methods = new Set<PropertyKey>();
	const callbacks = new Set<PropertyKey>();
	if (holdsMember(object, "render")) for (const key of componentMethods) methods.add(key);
	if (holdsMember(object, "getText") && holdsMember(object, "setText")) {
		for (const key of editorMethods) methods.add(key);
		for (const key of editorCallbacks) callbacks.add(key);
	}
	if (holdsMember(object, "getSuggestions") && holdsMember(object, "applyCompletion")) {
		for (const key of providerMethods) methods.add(key);
		for (const key of providerCallbacks) callbacks.add(key);
	}
	return { methods, callbacks };
}

/**
 * `answer`, an `AutocompleteProvider.applyCompletion` result, as core reads it: each member read when core reads it,
 * from `answer` with `answer` as the receiver and observed as extension code, getters on its prototype included, and an
 * `onApplied` function, which core calls after the method returned, bound with `answer` as its receiver, one wrapper
 * per function. The facade stands on an empty object, so a frozen answer can answer a bound `onApplied` too.
 */
function bindCompletionAnswer(answer: unknown, recorder: ExtensionFailureRecorder): unknown {
	if (typeof answer !== "object" || answer === null) return answer;
	const target: object = answer;
	const wrappers = new WeakMap<object, unknown>();
	return new Proxy(Object.create(null) as object, {
		get: (_stand, prop) => {
			const value: unknown = observeExtensionCode(() => Reflect.get(target, prop, target), recorder);
			if (prop !== "onApplied" || !isExtensionMethod(value)) return value;
			let bound = wrappers.get(value);
			if (bound === undefined) wrappers.set(value, (bound = bindExtensionFunction(value, recorder, target)));
			return bound;
		},
		has: (_stand, prop) => Reflect.has(target, prop),
		ownKeys: () => Reflect.ownKeys(target),
		getOwnPropertyDescriptor: (_stand, prop) => {
			const descriptor = Reflect.getOwnPropertyDescriptor(target, prop);
			return descriptor && { ...descriptor, configurable: true };
		},
		getPrototypeOf: () => Reflect.getPrototypeOf(target),
	});
}

/** `fn`, the interface member `key` of `receiver`, bound ({@link bindExtensionFunction}), with its answer's callbacks. */
function bindInterfaceMember(
	key: PropertyKey,
	fn: (...args: never[]) => unknown,
	recorder: ExtensionFailureRecorder,
	receiver: object,
): unknown {
	const bound = bindExtensionFunction(fn, recorder, receiver);
	if (key !== "applyCompletion" || bound === fn) return bound;
	const withAnswer = function (this: unknown, ...args: never[]): unknown {
		const answer: unknown = Reflect.apply(bound, this, args);
		return answer instanceof Promise
			? answer.then(made => bindCompletionAnswer(made, recorder))
			: bindCompletionAnswer(answer, recorder);
	};
	boundFunctions.add(withAnswer);
	Object.defineProperty(withAnswer, WRAPPED_ORIGINAL, { value: fn });
	return withAnswer;
}

/** Hands back a member's wrapper for its name and function ({@link bindOncePerFunction}). */
type MemberBinder = (key: PropertyKey, fn: (...args: never[]) => unknown) => unknown;

/**
 * `bind` with one answer per member name and function: a later call with the same pair answers what the first one did,
 * so a member core reads again hands it the same wrapper.
 */
function bindOncePerFunction(bind: MemberBinder): MemberBinder {
	const wrappers = new Map<PropertyKey, WeakMap<object, unknown>>();
	return (key, fn) => {
		let byFunction = wrappers.get(key);
		if (!byFunction) wrappers.set(key, (byFunction = new WeakMap()));
		let bound = byFunction.get(fn);
		if (bound === undefined) byFunction.set(fn, (bound = bind(key, fn)));
		return bound;
	};
}

/**
 * Wraps, on `object` itself, what core calls or reads there, and answers true; answers false, changing nothing, where
 * `object` holds an interface member it cannot redefine (not configurable). Each interface member
 * ({@link interfaceMembers}), held yet or not, becomes an own accessor slot that hands core the member bound with
 * `object` as its receiver ({@link bindInterfaceMember}), also a function assigned to it later. A callback core assigns
 * keeps the function core gave it, as core reads it back, and binds one assigned while extension code runs: core cannot
 * tell the two writes apart otherwise. Each getter becomes an own accessor whose read core makes is observed and whose
 * function answer is bound, one wrapper per function, unless core assigned that function to a callback. Extension code
 * that reads `object` while it runs (its own `this.render`, its own getter) gets the members as they are, so its own
 * identities hold and a failure it catches from its own member stays its own. Any other member, and an own getter of
 * another name that cannot be redefined, stays as it is.
 */
function bindObjectInPlace(object: object, recorder: ExtensionFailureRecorder): boolean {
	const { methods, callbacks } = interfaceMembers(object);
	for (const key of Reflect.ownKeys(object)) {
		if ((methods.has(key) || callbacks.has(key)) && !Object.getOwnPropertyDescriptor(object, key)!.configurable) {
			return false;
		}
	}
	const bindMember = bindOncePerFunction((key, fn) => bindInterfaceMember(key, fn, recorder, object));
	const bindValue = (key: PropertyKey, value: unknown): unknown =>
		isExtensionMethod(value) ? bindMember(key, value) : value;
	const defineSlot = (key: PropertyKey, initial: unknown, enumerable: boolean, coreAssigns: boolean): void => {
		let raw = initial;
		let bound = bindValue(key, initial);
		Object.defineProperty(object, key, {
			get: () => (extensionCallDepth > 0 ? raw : bound),
			set: (value: unknown) => {
				raw = value;
				bound = coreAssigns && extensionCallDepth === 0 ? value : bindValue(key, value);
			},
			enumerable,
			configurable: true,
		});
	};
	const seen = new Set<PropertyKey>(["constructor"]);
	for (let level: object | null = object; level && level !== Object.prototype; level = Object.getPrototypeOf(level)) {
		for (const key of Reflect.ownKeys(level)) {
			if (seen.has(key)) continue;
			seen.add(key);
			const descriptor = Object.getOwnPropertyDescriptor(level, key)!;
			if (level === object && !descriptor.configurable) continue;
			const enumerable = level === object ? (descriptor.enumerable ?? false) : false;
			const { get, set } = descriptor;
			if (get || set) {
				const coreAssigned = new WeakSet<object>();
				Object.defineProperty(object, key, {
					get:
						get &&
						(() => {
							if (extensionCallDepth > 0) return Reflect.apply(get, object, []);
							const value: unknown = observeExtensionCode(() => Reflect.apply(get, object, []), recorder);
							return typeof value === "function" && coreAssigned.has(value) ? value : bindValue(key, value);
						}),
					set:
						set &&
						((value: unknown) => {
							if (extensionCallDepth > 0) return Reflect.apply(set, object, [value]);
							if (callbacks.has(key) && typeof value === "function") coreAssigned.add(value);
							return observeExtensionCode(() => Reflect.apply(set, object, [value]), recorder);
						}),
					enumerable,
					configurable: true,
				});
			} else if (methods.has(key) || callbacks.has(key)) {
				defineSlot(key, descriptor.value, enumerable, callbacks.has(key));
			}
		}
	}
	for (const key of methods) if (!seen.has(key)) defineSlot(key, undefined, false, false);
	for (const key of callbacks) if (!seen.has(key)) defineSlot(key, undefined, false, true);
	return true;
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
	Object.defineProperty(wrapped, WRAPPED_ORIGINAL, { value: factory });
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

/**
 * `options` an extension hands to core, as a copy with its prototype whose functions are bound
 * ({@link bindExtensionFunction}) with `options` as their receiver, which its state and private fields need: core can
 * spread the copy or call it as before. Every accessor of `options` or its prototype chain runs on `options` observed
 * as extension code ({@link observeExtensionCode}), and a function it answers is bound too. `options` itself where it
 * holds neither.
 */
export function bindExtensionOptions<T extends object>(
	options: T | undefined,
	recorder: ExtensionFailureRecorder,
): T | undefined {
	if (options === undefined) return undefined;
	const bindValue = (value: unknown): unknown =>
		isExtensionMethod(value) ? bindExtensionFunction(value, recorder, options) : value;
	const observedAccessor = (key: PropertyKey, enumerable: boolean): PropertyDescriptor => ({
		get: () => bindValue(observeExtensionCode(() => Reflect.get(options, key, options), recorder)),
		set: (value: unknown) => {
			observeExtensionCode(() => Reflect.set(options, key, value, options), recorder);
		},
		enumerable,
		configurable: true,
	});
	const own: Record<PropertyKey, PropertyDescriptor> = Object.getOwnPropertyDescriptors(options);
	let bound = false;
	for (const key of Reflect.ownKeys(own)) {
		const descriptor = own[key]!;
		if (descriptor.get || descriptor.set) {
			own[key] = observedAccessor(key, descriptor.enumerable ?? false);
			bound = true;
		} else if (isExtensionMethod(descriptor.value)) {
			descriptor.value = bindValue(descriptor.value);
			bound = true;
		}
	}
	const proto: object | null = Object.getPrototypeOf(options);
	for (let level = proto; level && level !== Object.prototype; level = Object.getPrototypeOf(level)) {
		for (const key of Reflect.ownKeys(level)) {
			if (key === "constructor" || Object.hasOwn(own, key)) continue;
			const descriptor = Object.getOwnPropertyDescriptor(level, key)!;
			if (descriptor.get || descriptor.set) {
				own[key] = observedAccessor(key, false);
			} else if (isExtensionMethod(descriptor.value)) {
				own[key] = { value: bindValue(descriptor.value), enumerable: false, writable: true, configurable: true };
			} else {
				continue;
			}
			bound = true;
		}
	}
	return bound ? (Object.create(proto, own) as T) : options;
}

/** Members of a tool definition that return a component core renders ({@link bindExtensionFactory}). */
const componentFactoryMembers: ReadonlySet<PropertyKey> = new Set(["renderCall", "renderResult"]);

/**
 * `object` (a tool definition, a custom command) as core keeps it: every function it has below `Object.prototype` is
 * bound ({@link bindExtensionFunction}, or {@link bindExtensionFactory} for a renderer) with `object` as its receiver,
 * every getter runs on `object` observed as extension code ({@link observeExtensionCode}) and answers one wrapper per
 * function, and every other member is read from `object`.
 */
export function bindExtensionMembers<T extends object>(object: T, recorder: ExtensionFailureRecorder): T {
	const bindMember = bindOncePerFunction((key, member) =>
		componentFactoryMembers.has(key)
			? bindExtensionFactory(member, recorder, object)
			: bindExtensionFunction(member, recorder, object),
	);
	const bound: PropertyDescriptorMap = {};
	for (let proto: object | null = object; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
		for (const key of Reflect.ownKeys(proto)) {
			if (key === "constructor" || Object.hasOwn(bound, key)) continue;
			const descriptor = Object.getOwnPropertyDescriptor(proto, key)!;
			if (descriptor.get || descriptor.set) {
				bound[key] = {
					get: () => {
						const value: unknown = observeExtensionCode(() => Reflect.get(object, key, object), recorder);
						return isExtensionMethod(value) ? bindMember(key, value) : value;
					},
					set: (value: unknown) => {
						observeExtensionCode(() => Reflect.set(object, key, value, object), recorder);
					},
					enumerable: descriptor.enumerable ?? false,
					configurable: true,
				};
				continue;
			}
			if (!isExtensionMethod(descriptor.value)) continue;
			bound[key] = {
				value: bindMember(key, descriptor.value),
				enumerable: descriptor.enumerable ?? false,
				writable: true,
				configurable: true,
			};
		}
	}
	return Object.create(object, bound) as T;
}

/**
 * The presence-watcher binder of each bus and recorder: every extension's view of one bus under one runtime hands the
 * bus the same wrapper of a function, so the bus keeps one watch per function across them, as it does for core.
 */
const watcherBinders = new WeakMap<EventBus, WeakMap<ExtensionFailureRecorder, MemberBinder>>();

/**
 * The event bus an extension sees: `bus` with every listener the extension subscribes bound
 * ({@link bindExtensionFunction}). The bus awaits a listener and logs what it throws, as for any listener. A presence
 * watcher gets one wrapper per function, bus and recorder ({@link watcherBinders}).
 */
export function extensionEventBus(bus: EventBus, recorder: ExtensionFailureRecorder): EventBus {
	let byRecorder = watcherBinders.get(bus);
	if (!byRecorder) watcherBinders.set(bus, (byRecorder = new WeakMap()));
	let bindWatcher = byRecorder.get(recorder);
	if (!bindWatcher) {
		byRecorder.set(
			recorder,
			(bindWatcher = bindOncePerFunction((_key, onChange) => bindExtensionFunction(onChange, recorder))),
		);
	}
	return Object.create(bus, {
		on: {
			value: (channel: string, handler: (data: unknown) => void): (() => void) =>
				bus.on(channel, bindExtensionFunction(handler, recorder)),
		},
		watchListeners: {
			value: (channel: string, onChange: (present: boolean) => void): (() => void) =>
				bus.watchListeners(channel, bindWatcher("watchListeners", onChange) as (present: boolean) => void),
		},
	}) as EventBus;
}
