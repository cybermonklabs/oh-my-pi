/**
 * A census, made at run time, of what a SQL store and the configuration that opens one read and call of a
 * database client, and of where a throw or a rejection there goes.
 *
 * {@link ClientRecorder} gives the code under test a recording client: a proxy that logs every `get`, `has`,
 * `ownKeys`, property description and call made of the client, of its `options`, of a transaction handle it
 * passes and of a connection it reserves, each with the code site that made it (the first stack frame outside
 * this file, used only to tell two sites apart). {@link clientCensus} runs a scenario once to find its accesses,
 * then once more per access with that one access throwing a planted error (a call: once throwing, once
 * rejecting), and routes the access by where the planted error went. Each access is planted on its own, not
 * each site: one site can be met first under a `catch` that holds the error and later where nothing does,
 * and only a throw at the later access routes that one. An access is named by its site, its step and its
 * occurrence: it is the `n`th access of that member at that site in that step. The count starts again in
 * each step, so a store's own timer (a heartbeat), which meets the same sites as the steps do and beats a
 * different number of times in each run, moves only the count of the step it beat in. The routes:
 *
 * - `held`: `SqlDriverError.of`, the constructor of every held client error, received it, and its text was
 *   shown nowhere. A read inside the store's boundary (its `read()`, its `call()`, its transaction's holding
 *   `catch`) is held wherever it is met, also where the store then swallows what it caught.
 * - `dropped`: nothing held it and nothing showed it: the code that met it let it go.
 * - `shown`: its text reached an error a step of the scenario met (its message or its printed form), a log
 *   line, a console warning or error, or a rejection nothing handled.
 * - `unreached`: the run with that access armed never made it, so nothing is known of it.
 * - `hung`: the run with that access armed did not end within {@link RUN_BOUND_MS}; the census goes on without it.
 *
 * A planted throw, not the stack of the access, tells whether a site is inside the boundary: what happens to a
 * throw there is the contract itself, whatever the code around the site is called, while a stack test would
 * name the boundary's own helpers and break when one is renamed. Watching `SqlDriverError.of` receive the
 * planted error, not only the error a step surfaces, is what routes a site whose throw the store swallows (a
 * probe whose failure it reads as an answer, a beat that logs and goes on): the surfaced outcome is the same
 * there whether the site was held or not.
 */

import { vi } from "bun:test";
import { SqlDriverError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger, toError } from "@oh-my-pi/pi-utils";

export type CensusTrap = "get" | "has" | "ownKeys" | "describe" | "apply";

export type CensusRoute = "held" | "dropped" | "shown" | "unreached" | "hung";

/** One read or call: what of the client it was made on, how, and the code site that made it. */
export interface ClientAccess {
	/**
	 * `client` (or the name {@link ClientRecorder.instrument} was given), `options`, `transaction` (a handle the
	 * client's `transaction()` passed), `reserved` (a connection `reserve()` gave), or `<on>.<member>` for a
	 * function read from one of those.
	 */
	readonly on: string;
	readonly trap: CensusTrap;
	/** The property read, described or tested; empty for `ownKeys` and for a call. */
	readonly key: string;
	/** `<directory>/<file>:<line>:<column>` of the first stack frame outside this file; empty when there is none. */
	readonly site: string;
}

/**
 * An access as a run met it: the step of the scenario it was made in, and its occurrence there, 1 for the first
 * access of that member at that site in that step, 2 for the second.
 */
export interface ClientOccurrence extends ClientAccess {
	readonly step: string;
	readonly occurrence: number;
}

/** What a run of a census plants: at the access `at`, a throw of `error`, or a call rejecting with it. */
export interface CensusFault {
	readonly at: ClientOccurrence;
	readonly mode: "throw" | "reject";
	readonly error: Error;
	readonly fired: PromiseWithResolvers<void>;
	firedYet: boolean;
}

/** What a recorder wraps: the client, its `options`, a handle it gave, or a function read from one of those. */
type Kind = "client" | "options" | "handle" | "function";

const HERE = import.meta.path;
const FRAME = /(\/[^()\s]*):(\d+):(\d+)\)?$/;
const NEVER = new Promise<void>(() => {});

/** The code site of the access being recorded: the first stack frame outside this file. */
function codeSite(): string {
	for (const line of (new Error().stack ?? "").split("\n").slice(1)) {
		const frame = FRAME.exec(line.trim());
		if (frame?.[1] && frame[1] !== HERE) return `${frame[1].split("/").slice(-2).join("/")}:${frame[2]}:${frame[3]}`;
	}
	return "";
}

function sameOccurrence(one: ClientOccurrence, other: ClientOccurrence): boolean {
	return (
		one.on === other.on &&
		one.trap === other.trap &&
		one.key === other.key &&
		one.site === other.site &&
		one.step === other.step &&
		one.occurrence === other.occurrence
	);
}

/** Record the reads and calls the code under test makes of a client, and throw at the one a census planted. */
export class ClientRecorder {
	/** Every access recorded, with the step of the scenario it was made in and its occurrence there. */
	readonly accesses: ClientOccurrence[] = [];
	/** The step of the scenario running now. */
	step = "";
	readonly #fault: CensusFault | undefined;
	readonly #targets = new WeakMap<object, object>();
	readonly #waiters = new Set<{ matches: (access: ClientAccess) => boolean; resolve: () => void }>();
	/** What a recorded `end()` returned, and the give-backs of connections that never reached the code under test. */
	readonly #pending: Promise<unknown>[] = [];
	#forwarding = 0;
	/** How many accesses of each member at each site each step has made so far. */
	readonly #occurrences = new Map<string, number>();

	constructor(fault?: CensusFault) {
		this.#fault = fault;
	}

	/** Whether the planted fault has fired. */
	get faulted(): boolean {
		return this.#fault?.firedYet ?? false;
	}

	/** Settles once the planted fault fires; never, when nothing is planted. */
	get fault(): Promise<void> {
		return this.#fault?.fired.promise ?? NEVER;
	}

	/** `client`, recorded: every read and call of it, of its `options`, and of what its calls give. */
	client<T extends object>(client: T): T {
		return this.#wrap(client, "client", "client") as T;
	}

	/**
	 * Record, as `on`, the reads of `members` that code holding `client` itself makes, not through a recording
	 * client of it: each member becomes an accessor of `client`'s own. A read a recording client of `client`
	 * forwards is recorded once, by that client. A member `client` holds fixed is left as it is. Returns what puts
	 * the members back.
	 */
	instrument(client: object, members: readonly string[], on: string): () => void {
		const originals = members
			.map(member => ({ member, original: Reflect.getOwnPropertyDescriptor(client, member) }))
			.filter(({ original }) => original?.configurable !== false);
		for (const { member, original } of originals) {
			const read = (): unknown => {
				if (!original) return Reflect.get(Object.getPrototypeOf(client) as object, member, client);
				return original.get ? original.get.call(client) : original.value;
			};
			Object.defineProperty(client, member, {
				configurable: true,
				get: () => {
					if (this.#forwarding > 0) return read();
					this.#throwIf(this.#note(on, "get", member));
					return this.#dress(client, on, "client", member, read());
				},
			});
		}
		return () => {
			for (const { member, original } of originals) {
				if (original) Object.defineProperty(client, member, original);
				else Reflect.deleteProperty(client, member);
			}
		};
	}

	/** Settles when an access `matches` is recorded. */
	until(matches: (access: ClientAccess) => boolean): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#waiters.add({ matches, resolve });
		return promise;
	}

	/** Settles when every promise a recorded `end()` returned, and every give-back, has settled. */
	async settle(): Promise<void> {
		await Promise.allSettled(this.#pending);
	}

	#wrap(target: object, on: string, kind: Kind): object {
		const recorder = this;
		const handler: ProxyHandler<object> = {
			get(inner, key) {
				const fault = recorder.#note(on, "get", key);
				if (fault && on === "reserved") recorder.#giveBack(inner, String(key));
				recorder.#throwIf(fault);
				return recorder.#dress(
					inner,
					on,
					kind,
					key,
					recorder.#forward(() => Reflect.get(inner, key, inner)),
				);
			},
			has(inner, key) {
				recorder.#throwIf(recorder.#note(on, "has", key));
				return Reflect.has(inner, key);
			},
			ownKeys(inner) {
				recorder.#throwIf(recorder.#note(on, "ownKeys", ""));
				return Reflect.ownKeys(inner);
			},
			getOwnPropertyDescriptor(inner, key) {
				recorder.#throwIf(recorder.#note(on, "describe", key));
				return Reflect.getOwnPropertyDescriptor(inner, key);
			},
		};
		if (kind === "function") {
			handler.apply = (inner, self, args) => {
				const fault = recorder.#note(on, "apply", "");
				if (fault && on.startsWith("reserved.")) recorder.#giveBack(self, on.slice("reserved.".length));
				if (fault?.mode === "reject") return Promise.reject(fault.error);
				recorder.#throwIf(fault);
				return recorder.#call(inner, on, self, args);
			};
		}
		const proxy = new Proxy(target, handler);
		this.#targets.set(proxy, target);
		return proxy;
	}

	/** What a read of `key` gives: a function or the client's `options` recorded too, anything else as it is. */
	#dress(inner: object, on: string, kind: Kind, key: PropertyKey, value: unknown): unknown {
		// A function's own members (`call`, `apply`, `bind`) run it through its recording proxy already.
		if (kind === "function") return value;
		const own = Reflect.getOwnPropertyDescriptor(inner, key);
		// A proxy must give a fixed property's own value: the read is recorded, the value passed as it is.
		if (own?.configurable === false && own.writable === false) return value;
		if (typeof value === "function") return this.#wrap(value, `${on}.${String(key)}`, "function");
		if (kind === "client" && key === "options" && typeof value === "object" && value !== null) {
			return this.#wrap(value, "options", "options");
		}
		return value;
	}

	#call(fn: object, on: string, self: unknown, args: unknown[]): unknown {
		// The function runs on the object it was read from, never on a proxy: a driver's method reads its own slots.
		const receiver =
			(typeof self === "object" || typeof self === "function") && self !== null
				? (this.#targets.get(self) ?? self)
				: self;
		const member = on.slice(on.lastIndexOf(".") + 1);
		const callback = args[0];
		const passed =
			member === "transaction" && typeof callback === "function"
				? [
						(handle: object, ...rest: unknown[]) =>
							callback(this.#wrap(handle, "transaction", "handle"), ...rest),
						...args.slice(1),
					]
				: args;
		const result = Reflect.apply(fn as (...values: unknown[]) => unknown, receiver, passed);
		if (member === "reserve") {
			return Promise.resolve(result).then(connection =>
				typeof connection === "object" && connection !== null
					? this.#wrap(connection, "reserved", "handle")
					: connection,
			);
		}
		if (member === "end" && result instanceof Promise) this.#pending.push(result);
		return result;
	}

	/**
	 * Do what a reserved connection's `member` would have done had no fault been planted there: a planted throw
	 * (or rejection) takes the place of the client's own call, and a connection nobody gives back keeps its client
	 * from ending. The `then` a promise reads as `reserve()` settles is the same: a throw there rejects it, and the
	 * connection never reaches the code under test. `release` and `then` release the connection, `close` closes it;
	 * any other member leaves it to the code under test, which still holds it.
	 */
	#giveBack(connection: unknown, member: string): void {
		const effect = member === "then" ? "release" : member;
		if (effect !== "release" && effect !== "close") return;
		if ((typeof connection !== "object" && typeof connection !== "function") || connection === null) return;
		const target = this.#targets.get(connection) ?? connection;
		const run = Reflect.get(target, effect);
		if (typeof run !== "function") return;
		const given = Promise.resolve().then(() => run.call(target));
		this.#pending.push(given.catch(() => undefined));
	}

	#forward<T>(read: () => T): T {
		this.#forwarding++;
		try {
			return read();
		} finally {
			this.#forwarding--;
		}
	}

	#note(on: string, trap: CensusTrap, key: PropertyKey): CensusFault | undefined {
		const access: ClientAccess = { on, trap, key: String(key), site: codeSite() };
		const step = this.step;
		const counted = [step, on, trap, access.key, access.site].join("\0");
		const occurrence = (this.#occurrences.get(counted) ?? 0) + 1;
		this.#occurrences.set(counted, occurrence);
		const met: ClientOccurrence = { ...access, step, occurrence };
		this.accesses.push(met);
		for (const waiter of this.#waiters) {
			if (!waiter.matches(access)) continue;
			this.#waiters.delete(waiter);
			waiter.resolve();
		}
		const fault = this.#fault;
		if (!fault || fault.firedYet || !sameOccurrence(fault.at, met)) return undefined;
		fault.firedYet = true;
		fault.fired.resolve();
		return fault;
	}

	#throwIf(fault: CensusFault | undefined): void {
		if (fault) throw fault.error;
	}
}

/** One run of a census's scenario. */
export interface CensusRun {
	readonly recorder: ClientRecorder;
	/** Run the step `name`, unless the planted fault has fired: a run ends with the step its fault fired in. */
	step(name: string, work: () => Promise<unknown>): Promise<void>;
	/** Run the cleanup `name` whether the planted fault has fired or not (a database the run made is dropped). */
	cleanup(name: string, work: () => Promise<unknown>): Promise<void>;
	/** `promise`, or the planted fault firing if that comes first: a step that waits never outlives its fault. */
	race(promise: Promise<unknown>): Promise<unknown>;
}

export interface CensusScenario {
	/** A client's error whose text carries {@link sentinel}: each access is made to throw, or reject with, a new one. */
	readonly planted: () => Error;
	readonly sentinel: string;
	/** One run, start to end: it makes its clients with `run.recorder`, and does each step through `run.step`. */
	readonly run: (run: CensusRun) => Promise<void>;
}

/** An access of a census, and the route a planted throw (or rejection) there took. */
export interface CensusEntry extends ClientOccurrence {
	readonly mode: "throw" | "reject";
	readonly route: CensusRoute;
	/** Each error a step met in the run that planted it, as `<step>: <message>`. */
	readonly outcome: readonly string[];
}

export interface Census {
	/** The first run, which planted nothing: each error a step met, and whether the sentinel was shown anywhere. */
	readonly baseline: { readonly outcome: readonly string[]; readonly shown: boolean };
	readonly entries: readonly CensusEntry[];
}

/** A member the code under test may leave unheld: the route a throw there must take, and why that is right. */
export interface CensusAllowance {
	readonly on: string;
	readonly trap: CensusTrap;
	readonly key: string;
	readonly route: CensusRoute;
	readonly reason: string;
}

/** How long one run may take: a run that hangs fails its access instead of the whole census, at the test's timeout. */
const RUN_BOUND_MS = 60_000;

/** How long a run waits, at the end of the step the first run met its access in, for a store's timer to meet it. */
const SITE_WAIT_MS = 5000;

/** Run `scenario` once, then once per access it made, with a throw (and, at a call, a rejection) planted there. */
export async function clientCensus(scenario: CensusScenario): Promise<Census> {
	const shownBy = [
		vi.spyOn(logger, "error"),
		vi.spyOn(logger, "warn"),
		vi.spyOn(logger, "info"),
		vi.spyOn(logger, "debug"),
		vi.spyOn(console, "warn"),
		vi.spyOn(console, "error"),
	];
	const held = vi.spyOn(SqlDriverError, "of");
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown): void => {
		unhandled.push(reason);
	};
	process.on("unhandledRejection", onUnhandled);
	const once = async (fault?: CensusFault, faultStep?: string) => {
		for (const spy of [...shownBy, held]) spy.mockClear();
		unhandled.length = 0;
		const recorder = new ClientRecorder(fault);
		const met: Array<{ step: string; error: unknown }> = [];
		const run: CensusRun = {
			recorder,
			async step(name, work) {
				if (recorder.faulted) return;
				recorder.step = name;
				try {
					await work();
				} catch (error) {
					met.push({ step: name, error });
				}
				// The first run may have met the access by a timer of the store's own (a heartbeat): wait for it here.
				if (fault && name === faultStep && !recorder.faulted) await within(recorder.fault, SITE_WAIT_MS);
			},
			async cleanup(name, work) {
				recorder.step = name;
				try {
					await work();
				} catch (error) {
					met.push({ step: name, error });
				}
			},
			race: promise => Promise.race([promise, recorder.fault]),
		};
		const bound = Promise.withResolvers<"hung">();
		const timer = setTimeout(() => bound.resolve("hung"), RUN_BOUND_MS);
		let hung = false;
		try {
			hung = (await Promise.race([scenario.run(run), bound.promise])) === "hung";
		} catch (error) {
			met.push({ step: "the scenario's own", error });
		} finally {
			clearTimeout(timer);
		}
		if (hung) met.push({ step: recorder.step, error: new Error(`the run did not end within ${RUN_BOUND_MS} ms`) });
		else await recorder.settle();
		// One turn of the event loop: a rejection nothing handled has been reported by then.
		const turn = Promise.withResolvers<void>();
		setImmediate(turn.resolve);
		await turn.promise;
		const text = [
			...met.map(({ error }) => `${toError(error).message}\n${Bun.inspect(error, { depth: 8 })}`),
			...shownBy.map(spy => Bun.inspect(spy.mock.calls, { depth: 8 })),
			...unhandled.map(reason => Bun.inspect(reason, { depth: 8 })),
		].join("\n");
		return {
			recorder,
			outcome: met.map(({ step, error }) => `${step}: ${toError(error).message}`),
			shown: text.includes(scenario.sentinel),
			hung,
			received: held.mock.calls.map(call => call[0]),
		};
	};
	try {
		const first = await once();
		const entries: CensusEntry[] = [];
		for (const at of first.recorder.accesses) {
			const modes: ReadonlyArray<CensusFault["mode"]> = at.trap === "apply" ? ["throw", "reject"] : ["throw"];
			for (const mode of modes) {
				const error = scenario.planted();
				const fault: CensusFault = { at, mode, error, fired: Promise.withResolvers<void>(), firedYet: false };
				const again = await once(fault, at.step);
				const route = again.hung ? "hung" : routeOf(fault.firedYet, again.shown, again.received.includes(error));
				entries.push({ ...at, mode, route, outcome: again.outcome });
			}
		}
		return { baseline: { outcome: first.outcome, shown: first.shown }, entries };
	} finally {
		process.off("unhandledRejection", onUnhandled);
		for (const spy of [...shownBy, held]) spy.mockRestore();
	}
}

function routeOf(fired: boolean, shown: boolean, held: boolean): CensusRoute {
	if (!fired) return "unreached";
	if (shown) return "shown";
	return held ? "held" : "dropped";
}

/** Settles when `promise` settles, or after `ms`, whichever comes first. */
export async function within(promise: Promise<unknown>, ms: number): Promise<void> {
	const bound = Promise.withResolvers<void>();
	const timer = setTimeout(bound.resolve, ms);
	try {
		await Promise.race([promise, bound.promise]);
	} finally {
		clearTimeout(timer);
	}
}

/** `<on> <trap> <key>`: the member an access is of, whatever its site. */
export function censusMember(access: Pick<ClientAccess, "on" | "trap" | "key">): string {
	return [access.on, access.trap, access.key].filter(Boolean).join(" ");
}

/** The members `entries` reached, each once, sorted. */
export function censusMembers(entries: readonly CensusEntry[]): string[] {
	return [...new Set(entries.map(censusMember))].sort();
}

/**
 * An entry as a census table prints it: the member, how it was planted, its route, and where it was met (its step,
 * its occurrence there, its site).
 */
export function censusLine(entry: CensusEntry): string {
	const how = entry.mode === "reject" ? " (rejecting)" : "";
	const where = `${entry.step} #${entry.occurrence}, at ${entry.site || "no frame"}`;
	return `${censusMember(entry)}${how}: ${entry.route} (${where})`;
}

/** Each entry not held and named by no allowance with its route, as {@link censusLine} prints it. */
export function outsideTheBoundary(entries: readonly CensusEntry[], allowances: readonly CensusAllowance[] = []) {
	const outside: string[] = [];
	for (const entry of entries) {
		if (entry.route === "held") continue;
		const allowed = allowances.some(each => censusMember(each) === censusMember(entry) && each.route === entry.route);
		if (!allowed) outside.push(censusLine(entry));
	}
	return outside;
}
