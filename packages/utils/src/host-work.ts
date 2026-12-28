import { scheduler } from "node:timers/promises";

type Work = {
	kind: string;
	created: Error;
	wakeAt?: number;
	background?: boolean;
};

const work = new Map<object, Work>();
const excluded = new WeakSet<object>();
let installed = false;

function startWork(handle: object, kind: string, schedule?: { wakeAt: number } | { background: true }): Work {
	const item = { kind, created: new Error(), ...schedule };
	if (!excluded.has(handle)) work.set(handle, item);
	return item;
}

/** Exclude a timer or passive server handle whose lifetime does not represent actor work. */
export function housekeeping<T extends object>(handle: T, reason: string): T {
	if (!reason.trim()) throw new Error("Housekeeping requires a reason");
	excluded.add(handle);
	work.delete(handle);
	return handle;
}

export function holdHostWork(kind: string): () => void {
	const handle = {};
	startWork(handle, kind);
	return () => {
		work.delete(handle);
	};
}

/** A protocol contributes work only while it has requests awaiting replies. */
export class PendingRequestMap<K, V> extends Map<K, V> {
	readonly #holds = new Map<K, () => void>();

	constructor(private readonly kind: string) {
		super();
	}

	override set(key: K, value: V): this {
		if (!this.#holds.has(key)) this.#holds.set(key, holdHostWork(this.kind));
		return super.set(key, value);
	}

	/** Keep matching an acknowledged stream's frames without counting its passive wait. */
	markListening(key: K): void {
		this.#holds.get(key)?.();
		this.#holds.delete(key);
	}

	override delete(key: K): boolean {
		const removed = super.delete(key);
		this.markListening(key);
		return removed;
	}

	override clear(): void {
		super.clear();
		for (const release of this.#holds.values()) release();
		this.#holds.clear();
	}
}

/** Hold from invocation through settlement, preserving synchronous results and thrown errors. */
export function runHostOperation<T>(kind: string, invoke: () => T): T {
	const release = holdHostWork(kind);
	let pending = false;
	try {
		const result = invoke();
		if (result instanceof Promise) {
			const completion = result.finally(release);
			pending = true;
			return completion as T;
		}
		return result;
	} finally {
		if (!pending) release();
	}
}

export function readHostWork(): { busy: boolean; backgroundJobs: number; wakeAt: number | undefined } {
	let busy = false;
	let backgroundJobs = 0;
	let wakeAt: number | undefined;
	for (const item of work.values()) {
		if (item.background) backgroundJobs++;
		else if (item.wakeAt === undefined) busy = true;
		else if (wakeAt === undefined || item.wakeAt < wakeAt) wakeAt = item.wakeAt;
	}
	return { busy, backgroundJobs, wakeAt };
}

export function describeHostWork(): { kind: string; wakeAt?: number; stack?: string }[] {
	return Array.from(work.values(), ({ kind, wakeAt, created }) => ({ kind, wakeAt, stack: created.stack }));
}

interface TimerState {
	delay: number;
	id: number;
	item: Work;
}

const timers = new WeakMap<Timer, TimerState>();
const timerIds = new Map<number, Timer>();
const timerPrototypes = new WeakSet<object>();

function forgetTimer(timer: Timer): void {
	const state = timers.get(timer);
	if (state && timerIds.get(state.id) === timer) timerIds.delete(state.id);
	work.delete(timer);
}

function armTimer(timer: Timer, state: TimerState): void {
	if (excluded.has(timer)) return;
	state.item.wakeAt = Date.now() + state.delay;
	timerIds.set(state.id, timer);
	work.set(timer, state.item);
}

function watchTimerMethods(timer: Timer): void {
	const prototype = Object.getPrototypeOf(timer);
	if (timerPrototypes.has(prototype)) return;
	timerPrototypes.add(prototype);
	const refresh = prototype.refresh as Timer["refresh"];
	prototype.refresh = function (this: Timer & { _destroyed?: boolean }): Timer {
		const result = refresh.call(this);
		const state = timers.get(this);
		if (state && !this._destroyed) armTimer(this, state);
		return result;
	};
	for (const key of ["close", Symbol.dispose] as const) {
		const original = prototype[key];
		if (typeof original !== "function") continue;
		prototype[key] = function (this: Timer): unknown {
			const result: unknown = original.call(this);
			forgetTimer(this);
			return result;
		};
	}
}

function wrapTimer<T extends (...args: never[]) => unknown>(start: T, kind: string): T {
	return new Proxy(start, {
		apply(target, receiver, args: unknown[]) {
			const callback = args[0];
			if (typeof callback !== "function") return Reflect.apply(target, receiver, args);
			args[0] = function (this: unknown, ...callbackArgs: unknown[]): unknown {
				if (kind === "setInterval") armTimer(timer, state);
				else forgetTimer(timer);
				const invoke = () => Reflect.apply(callback, this, callbackArgs) as unknown;
				return excluded.has(timer) ? invoke() : runHostOperation(`${kind} callback`, invoke);
			};
			const timer = Reflect.apply(target, receiver, args) as Timer & { _idleTimeout?: number };
			const delay = kind === "setImmediate" ? 0 : (timer._idleTimeout ?? effectiveDelay(args[1]));
			const item = startWork(timer, kind, { wakeAt: Date.now() + delay });
			const state = { delay, id: Number(timer), item };
			timers.set(timer, state);
			timerIds.set(state.id, timer);
			watchTimerMethods(timer);
			return timer;
		},
	});
}

function effectiveDelay(value: unknown): number {
	return typeof value === "number" && value >= 1 && value <= 2_147_483_647 ? Math.trunc(value) : 1;
}

function wrapClear<T extends (...args: never[]) => void>(clear: T): T {
	return new Proxy(clear, {
		apply(target, receiver, args: [string | number | Timer | undefined]) {
			const result = Reflect.apply(target, receiver, args);
			const argument = args[0];
			const timer = typeof argument === "object" ? argument : timerIds.get(Number(argument));
			if (timer) forgetTimer(timer);
			return result;
		},
	});
}

function wrapSleep<T extends (value: never, ...args: never[]) => Promise<void>>(start: T, kind: string): T {
	return new Proxy(start, {
		apply(target, receiver, args: [number | Date | undefined]) {
			const original = Reflect.apply(target, receiver, args) as Promise<void>;
			const done = original.finally(() => {
				work.delete(done);
			});
			const value = args[0];
			const wakeAt =
				value instanceof Date && Number.isFinite(value.valueOf())
					? Math.max(Date.now(), value.valueOf())
					: Date.now() + effectiveDelay(value);
			startWork(done, kind, { wakeAt });
			return done;
		},
	});
}

function wrapOperation<T extends object>(original: T, kind: string): T {
	return new Proxy(original, {
		apply(target, receiver, args) {
			return runHostOperation(kind, () => Reflect.apply(target as (...args: unknown[]) => unknown, receiver, args));
		},
	});
}

function wrapSpawn(spawn: typeof Bun.spawn): typeof Bun.spawn {
	return new Proxy(spawn, {
		apply(target, receiver, args) {
			const subprocess = Reflect.apply(target, receiver, args) as Bun.Subprocess;
			startWork(subprocess, "Bun.spawn", { background: true });
			const forget = () => {
				work.delete(subprocess);
			};
			void subprocess.exited.then(forget, forget);
			return subprocess;
		},
	});
}

function wrapWorker(WorkerClass: typeof Worker): typeof Worker {
	return new Proxy(WorkerClass, {
		construct(target, args, newTarget) {
			const worker = Reflect.construct(target, args, newTarget) as Worker;
			startWork(worker, "Worker", { background: true });
			worker.addEventListener(
				"close",
				() => {
					work.delete(worker);
				},
				{ once: true },
			);
			return worker;
		},
	});
}

function wrapWebSocket(WebSocketClass: typeof WebSocket): typeof WebSocket {
	return new Proxy(WebSocketClass, {
		construct(target, args, newTarget) {
			const socket = Reflect.construct(target, args, newTarget) as WebSocket;
			const release = holdHostWork("WebSocket handshake");
			const stop = () => {
				socket.removeEventListener("open", stop);
				socket.removeEventListener("close", stop);
				release();
			};
			socket.addEventListener("open", stop);
			socket.addEventListener("close", stop);
			return socket;
		},
	});
}

function wrapShellStart<T extends (...args: never[]) => unknown>(original: T, started: WeakSet<object>): T {
	return new Proxy(original, {
		apply(target, shell: Promise<unknown>, args) {
			const result: unknown = Reflect.apply(target, shell, args);
			if (!started.has(shell)) {
				started.add(shell);
				startWork(shell, "Bun shell", { background: true });
				const stop = () => {
					work.delete(shell);
				};
				// ShellPromise.then starts the command. Attach the observer without invoking it again.
				void Promise.prototype.then.call(shell, stop, stop);
			}
			return result;
		},
	});
}

function wrapMicrotask(start: typeof queueMicrotask): typeof queueMicrotask {
	return new Proxy(start, {
		apply(target, receiver, [callback]: [() => unknown]) {
			if (typeof callback !== "function") return Reflect.apply(target, receiver, [callback]);
			const release = holdHostWork("queueMicrotask");
			try {
				return Reflect.apply(target, receiver, [
					() => {
						release();
						return runHostOperation("queueMicrotask callback", callback);
					},
				]);
			} catch (error) {
				release();
				throw error;
			}
		},
	});
}

function wrapCron(cron: typeof Bun.cron): typeof Bun.cron {
	const patched = new WeakSet<object>();
	cron.remove = wrapOperation(cron.remove, "Bun.cron.remove");
	return new Proxy(cron, {
		apply(target, receiver, args: unknown[]) {
			const callback = args[1];
			if (typeof callback !== "function") {
				return runHostOperation("Bun.cron registration", () => Reflect.apply(target, receiver, args));
			}
			args[1] = function (this: Bun.CronJob): unknown {
				const invoke = () => Reflect.apply(callback, this, []) as unknown;
				return excluded.has(this) ? invoke() : runHostOperation("Bun.cron callback", invoke);
			};
			const job = Reflect.apply(target, receiver, args) as Bun.CronJob;
			startWork(job, "Bun.cron schedule");
			const prototype = Object.getPrototypeOf(job) as Bun.CronJob;
			if (!patched.has(prototype)) {
				patched.add(prototype);
				for (const key of ["stop", Symbol.dispose] as const) {
					const stop = prototype[key];
					Object.defineProperty(prototype, key, {
						...Object.getOwnPropertyDescriptor(prototype, key),
						value(this: Bun.CronJob) {
							try {
								return stop.call(this);
							} finally {
								work.delete(this);
							}
						},
					});
				}
			}
			return job;
		},
	});
}

/** The installed function identities, keyed by the runtime entry point each replaces. */
export const hostWorkWrappers = new Map<string, unknown>();

export function installHostWork(): void {
	if (installed) return;
	installed = true;
	function replace<T extends object, K extends keyof T>(target: T, key: K, value: T[K], name: string): void {
		target[key] = value;
		hostWorkWrappers.set(name, value);
	}
	replace(globalThis, "setTimeout", wrapTimer(globalThis.setTimeout, "setTimeout"), "setTimeout");
	replace(globalThis, "setInterval", wrapTimer(globalThis.setInterval, "setInterval"), "setInterval");
	replace(globalThis, "setImmediate", wrapTimer(globalThis.setImmediate, "setImmediate"), "setImmediate");
	replace(globalThis, "queueMicrotask", wrapMicrotask(globalThis.queueMicrotask), "queueMicrotask");
	replace(globalThis, "clearTimeout", wrapClear(globalThis.clearTimeout), "clearTimeout");
	replace(globalThis, "clearInterval", wrapClear(globalThis.clearInterval), "clearInterval");
	replace(globalThis, "clearImmediate", wrapClear(globalThis.clearImmediate), "clearImmediate");
	replace(scheduler, "wait", wrapSleep(scheduler.wait, "scheduler.wait"), "scheduler.wait");
	replace(scheduler, "yield", wrapOperation(scheduler.yield, "scheduler.yield"), "scheduler.yield");
	replace(Bun, "sleep", wrapSleep(Bun.sleep, "Bun.sleep"), "Bun.sleep");
	replace(Bun, "cron", wrapCron(Bun.cron), "Bun.cron");
	replace(globalThis, "fetch", wrapOperation(globalThis.fetch, "fetch"), "fetch");
	for (const method of ["json", "text", "arrayBuffer"] as const) {
		const name = `Response.${method}`;
		replace(Response.prototype, method, wrapOperation(Response.prototype[method], name), name);
	}
	for (const method of [
		"build",
		"connect",
		"readableStreamToArray",
		"readableStreamToArrayBuffer",
		"readableStreamToBlob",
		"readableStreamToBytes",
		"readableStreamToFormData",
		"readableStreamToJSON",
		"readableStreamToText",
		"resolve",
		"udpSocket",
		"write",
		"zstdCompress",
		"zstdDecompress",
	] as const) {
		const name = `Bun.${method}`;
		replace(Bun, method, wrapOperation(Bun[method], name), name);
	}
	const shellPrototype = Bun.$.ShellPromise.prototype as Bun.$.ShellPromise & { run(): void };
	const startedShells = new WeakSet<object>();
	for (const method of ["then", "run"] as const) {
		replace(
			shellPrototype,
			method,
			wrapShellStart(shellPrototype[method], startedShells),
			`Bun.$.ShellPromise.${method}`,
		);
	}
	replace(Bun, "spawn", wrapSpawn(Bun.spawn), "Bun.spawn");
	replace(globalThis, "Worker", wrapWorker(globalThis.Worker), "Worker");
	replace(globalThis, "WebSocket", wrapWebSocket(globalThis.WebSocket), "WebSocket");
	Object.defineProperty(globalThis, Symbol.for("@oh-my-pi/pi-natives/actor-work"), { value: runHostOperation });
}
