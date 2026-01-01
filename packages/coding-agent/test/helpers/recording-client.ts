/**
 * A census, made at run time, of what a SQL store and the configuration that opens one read and call of a
 * database client, and of where a throw or a rejection there goes.
 *
 * {@link ClientRecorder} gives the code under test a recording client: a proxy that logs every `get`, `has`,
 * `ownKeys`, property description and call made of the client, of its `options`, of a transaction handle it
 * passes, of a connection it reserves, of what each call answers and of each row of a statement's answer, each
 * with its code site (a label used only to tell two accesses apart; see "What a site is" below).
 * {@link clientCensus} runs a scenario once to find its accesses,
 * then once more per access with that one access throwing a planted error (a call: once throwing, once
 * rejecting), and routes the access by where the planted error went. Each access is planted on its own, not
 * each site: one site can be met first under a `catch` that holds the error and later where nothing does,
 * and only a throw at the later access routes that one. An access is named by its site, its step and its
 * occurrence: it is the `n`th access of that member at that site in that step. The count starts again in
 * each step, so a store's own timer (a heartbeat), which meets the same sites as the steps do and beats a
 * different number of times in each run, moves only the count of the step it beat in. A scenario may ask for one
 * planted access per consumption point instead ({@link CensusScenario.point}, {@link censusPoint}: a site and what
 * was read there, an answer's item at any index), where it makes thousands of accesses at a few dozen points and
 * every one of them is inside one guard; it then plants the first access the first run made at each. The routes:
 *
 * - `held`: `SqlDriverError.of`, the constructor of every held client error, received it, and its text was
 *   shown nowhere. A read inside the store's boundary (its `read()`, its `call()`, its adoption of what a call
 *   answers and the copy it makes there of each row, its transaction's holding `catch`) is held wherever it is
 *   met, also where the store then swallows what it caught.
 * - `dropped`: nothing held it and nothing showed it: the code that met it let it go. A call's planted rejection
 *   that the code never takes is let go too: the recorder takes each rejection it plants itself. Bun's test runner
 *   fails the running test at a rejection nothing took, whatever `unhandledRejection` listener is set, and starts the
 *   next test while that test's census still runs, its spies put back under it.
 * - `shown`: its text reached an error a step of the scenario met (its message or its printed form), a log
 *   line, or a console warning or error.
 * - `unreached`: the run with that access armed never made it, so nothing is known of it.
 * - `hung`: the run with that access armed did not end within {@link RUN_BOUND_MS}; the census goes on without it.
 *
 * What a site is: `<directory>/<file>:<line>:<column>` of the innermost stack frame outside this file that
 * JavaScriptCore (Bun's engine) kept. It is a label, not always the line that made the access: the engine does not
 * keep every frame, and no census can name a frame the engine dropped. A frame is in this file when its whole path,
 * spaces and all, is this file's: a checkout path with a space (`/home/me/my work/...`) changes no site. A frame may
 * print its path as a POSIX path, a Windows path with its drive letter (`C:\...` or `C:/...`) or a `file://` URL;
 * each is compared as a POSIX path is (a URL decoded, `\` as `/`, the drive letter in either case) and named by its
 * last two parts. The Windows forms are pinned only on frames a row builds: no run of this file is on Windows, so how
 * JavaScriptCore prints a frame there is not known here.
 *
 * - In strict code (every module) the engine drops the frame of a function that is not async at a call it makes
 *   in tail position (a proper tail call). An access made in that call (`Reflect.get(client, key)` as an arrow
 *   function's body, the call in `return client.unsafe(text)`) is named at the line that called the function, so
 *   two calls of it from two lines are two sites, each met first there.
 * - Bun's transpiler puts some calls in tail position that the source does not: it runs
 *   `const r = client.unsafe(text); return r;` as `return client.unsafe(text);`. Such a call is named at its
 *   caller's line too.
 * - A read that is no call (`client.options`, the read of `unsafe` before that call) keeps the function's own
 *   line, and so does every call an async function makes.
 * - A tail call to a builtin the optimizer inlines (`Object.keys`, `Reflect.ownKeys`) drops the frame only until
 *   the function that makes it is optimized, so the same reader can give two sites (its callers' lines) and later
 *   one (its own line). A census whose first run met such an access before the optimizer did, and whose planted
 *   run meets it after, finds the access `unreached`.
 * - The store's boundary: `read` in `heldErrorsClient` (`session/sql-session-storage.ts`) is given each read below
 *   `options`, and each call the store makes of its client but `transaction()`, of a transaction handle and of a
 *   reserved connection, as an arrow function whose body is one call: of `Reflect.get` for a read below `options`
 *   (`() => Reflect.get(options, key)`), of the client's member for a call (`() => client.unsafe(query, values)`).
 *   That call is in tail position, so each of those is named at that `read`'s `return get();`, not at the line that
 *   wrote it; find that line by its text, as its number moves when the store changes. A body that reads with no call
 *   (`() => options[key]`) makes no tail call, and its read would keep its own line. The client's `transaction()`,
 *   which the boundary's async `transaction` calls itself, and each read of a member of the client (`client.unsafe`,
 *   `client.end`) keep their own lines.
 *
 * Where the recorder cannot see, the census fails, naming each path: a path it cannot see is a finding, never a
 * silent pass. A proxy must give a nonconfigurable, nonwritable property's own value, so a function or an
 * `options` held that way is given as it is, and nothing read or called of it is recorded or planted; and
 * {@link ClientRecorder.instrument} cannot take the place of a member the client holds nonconfigurable, or of a new
 * one on a client that takes no new property. A census that went on there would pass without the accesses it
 * never saw.
 *
 * What the census does not fail on: the recorder records only what it wraps, which is the client, its `options`, a
 * transaction handle, a reserved connection, a function read from one of them, what a call of one of them answers
 * (its promise, that promise's `then`, the value it fulfills with) and each item of a statement's answer (a row, or
 * one statement's answer of several). It gives every other value as it is, and nothing read or called beneath that
 * value is recorded or planted, with no failure. That class is:
 *
 * - A property description's value. A description is the client's own, so
 *   `Reflect.getOwnPropertyDescriptor(client, "options")?.value` is recorded as the lookup alone
 *   (`client describe options`), and nothing read or called of that value (the getter of its `adapter`) is.
 * - The client's prototype. The proxy has no `getPrototypeOf` trap, so `Object.getPrototypeOf(client)` is not
 *   recorded and gives the client's own prototype: a method read from it is not recorded, and its call
 *   (`.ping.call(client)`) is neither recorded nor planted. Only what the method then reads of `client` is.
 * - An object below `options` (`options.ssl`), and any other object a read gives that is not `options`. The read is
 *   recorded (`options get ssl`); nothing read or called of what it gave is.
 * - The value of a row's field that is an object (bytes, an array, an object). The read of the field is recorded
 *   (`client.unsafe.result.0 get content`); nothing read of what it gave is: a proxy in its place would fail the
 *   brand checks a copy of bytes makes. A row of the driver-text test pins the store's copy of such values.
 * - What the calls of a client recorded with `answers: false` answer, but for the connection `reserve()` gives.
 *
 * The store censuses meet no property description (a row checks it), and nothing in the store reads its client's
 * prototype. Below `options` the store reads only `adapter`, `filename` and `max`, none of them an object. The
 * census from open to close records its client with `answers: false`, as each read of an answer and of each field
 * of a row would plant a run of its own; the answer census records them, over a smaller scenario. The store copies
 * each row inside its boundary as it adopts the answer, so it reads nothing of a row after that.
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

/** One read or call: what of the client it was made on, how, and its code site. */
export interface ClientAccess {
	/**
	 * `client` (or the name {@link ClientRecorder.instrument} was given), `options`, `transaction` (a handle the
	 * client's `transaction()` passed), `reserved` (a connection `reserve()` gave), or `<on>.<member>` for a
	 * function read from one of those; `<call>.result` for what the call `<call>` answered (its promise, and the value
	 * that fulfills with), and `<call>.result.<index>` for an item of a statement's answer (a row, or one statement's
	 * answer of several), unless the client is recorded with `answers: false` (see {@link ClientRecorder.client}).
	 */
	readonly on: string;
	readonly trap: CensusTrap;
	/** The property read, described or tested; empty for `ownKeys` and for a call. */
	readonly key: string;
	/**
	 * `<directory>/<file>:<line>:<column>` of the innermost stack frame outside this file that the engine kept; empty
	 * when there is none. A label to tell accesses apart, not always the line that made the access: an access made in
	 * a call in tail position (one Bun's transpiler put there too) is named at the line that called the function
	 * making it; a tail call to a builtin the optimizer inlines keeps that frame once it is optimized; and every call
	 * and every read below `options` that the store's boundary makes through its `read` is named at that `read`'s
	 * `return get();` in `session/sql-session-storage.ts` (see "What a site is" at the head of this file).
	 */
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

/**
 * What a recorder wraps: the client, its `options`, a handle it gave, a function read from one of those, what a call
 * answered (`answer`) and a row of a statement's answer (`row`).
 */
type Kind = "client" | "options" | "handle" | "function" | "answer" | "row";

/** How the recorder wraps a value beyond its kind. */
interface Wrapping {
	/** Whether what each call answers is recorded too (see {@link ClientRecorder.client}). */
	readonly answers: boolean;
	/** For a function read as an answer's `then`: the value the answer fulfills with, as its callback is given it. */
	readonly fulfilled?: (value: unknown) => unknown;
}

/** An item's key in an array: a canonical index. */
const INDEX = /^(?:0|[1-9]\d*)$/;

/** What an answer's `then` is named, as a function read from what a call answered (`<call>.result.then`). */
const ANSWER_THEN = /\.result\.then$/;

/** Whether `value` can be wrapped, and read: an object or a function, never a primitive. */
function isObjectLike(value: unknown): value is object {
	return (typeof value === "object" && value !== null) || typeof value === "function";
}

const HERE = import.meta.path;
/**
 * A stack frame as JavaScriptCore prints it, `at <name> (<location>:<line>:<column>)` or
 * `at <location>:<line>:<column>`: the location is all of it, spaces and parentheses too. It is a POSIX path
 * (`/home/me/...`), a Windows path with its drive letter (`C:\Users\me\...` or `C:/Users/me/...`) or a `file://` URL.
 */
const FRAME = /(?:\(|\bat )((?:\/|[A-Za-z]:[\\/]|file:\/\/).*):(\d+):(\d+)\)?$/;
const NEVER = new Promise<void>(() => {});

/** Why the recorder cannot see beneath a value a proxy must give as it is. */
const FIXED_VALUE =
	"a nonconfigurable, nonwritable property, whose own value a proxy must give as it is, so nothing read or " +
	"called of it is recorded or planted";

/** Why the recorder cannot see a member of the client that {@link ClientRecorder.instrument} cannot take over. */
const FIXED_MEMBER =
	"the client lets no accessor take its place (a nonconfigurable property, or a new one on a client that takes " +
	"no new property), so no read of it is recorded or planted";

/**
 * The path a frame's location names, so that two spellings of one file compare equal: a `file://` URL as the path it
 * names (percent escapes decoded), each `\` as `/`, and a Windows drive letter in upper case (a URL's path of a
 * Windows file starts `/C:/`, its path `C:/`). A URL that does not parse is kept as it is printed.
 */
function framePath(location: string): string {
	let path = location;
	if (path.startsWith("file://")) {
		try {
			path = decodeURIComponent(new URL(path).pathname);
		} catch {
			// Kept as printed: it then names no file this one is, and a site is a label.
		}
	}
	path = path.replaceAll("\\", "/");
	const drive = /^\/?([A-Za-z]):\//.exec(path);
	return drive?.[1] ? `${drive[1].toUpperCase()}:/${path.slice(drive[0].length)}` : path;
}

/**
 * The site in `stack`, an `Error`'s stack as JavaScriptCore prints it: `<directory>/<file>:<line>:<column>` of its
 * innermost frame whose path is not `own`, or empty when there is none. A path is compared whole: cut at a space (a
 * checkout at `/home/me/my work/`), the recorder's own frames would not be `own`, and its own line would name every
 * access. A frame's path may be a POSIX path, a Windows path with its drive letter (either separator) or a `file://`
 * URL, and `own` either kind of path: each is compared, and named, as {@link framePath} gives it. The Windows and
 * URL forms are read from frame strings the rows build; no run of this file on a Windows engine has printed one.
 */
export function stackSite(stack: string, own: string): string {
	const ownPath = framePath(own);
	for (const line of stack.split("\n").slice(1)) {
		const frame = FRAME.exec(line.trim());
		if (!frame?.[1]) continue;
		const path = framePath(frame[1]);
		if (path !== ownPath) return `${path.split("/").slice(-2).join("/")}:${frame[2]}:${frame[3]}`;
	}
	return "";
}

/** The code site of the access being recorded: the innermost stack frame outside this file that the engine kept. */
function codeSite(): string {
	return stackSite(new Error().stack ?? "", HERE);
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
	/**
	 * Each path where the recorder could not see, once each, as `<path>, at <site> in step "<step>": <why>`: a
	 * value it would record that a proxy must give as it is, or a member {@link instrument} could not take the place
	 * of. {@link clientCensus} fails naming them.
	 */
	readonly unplantable: string[] = [];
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

	/**
	 * `client`, recorded: every read and call of it, of its `options`, of a handle or a connection it gives, of what
	 * each call answers (its promise, that promise's `then`, the value it fulfills with) and of each item of a
	 * statement's answer (a row, or one statement's answer of several), as `<call>.result` and `<call>.result.<index>`.
	 * A row's fields are given as they are: nothing read of a field's value is recorded (see the head of this file).
	 * `answers: false` records no answer: a census whose subject is not what calls answer, and whose scenario would
	 * plant far more runs with them, says so where it asks for that.
	 */
	client<T extends object>(client: T, options: { readonly answers?: boolean } = {}): T {
		return this.#wrap(client, "client", "client", { answers: options.answers !== false }) as T;
	}

	/**
	 * Record, as `on`, the reads of `members` that code holding `client` itself makes, not through a recording
	 * client of it: each member becomes an accessor of `client`'s own. A read a recording client of `client`
	 * forwards is recorded once, by that client. A member whose place no accessor can take (a nonconfigurable
	 * property, or a new one on a client that takes no new property) is left as it is and noted in
	 * {@link unplantable}, which fails the census. Returns what puts the members back.
	 */
	instrument(client: object, members: readonly string[], on: string): () => void {
		const taken: Array<{ member: string; original: PropertyDescriptor | undefined }> = [];
		for (const member of members) {
			const original = Reflect.getOwnPropertyDescriptor(client, member);
			const read = (): unknown => {
				if (!original) return Reflect.get(Object.getPrototypeOf(client) as object, member, client);
				return original.get ? original.get.call(client) : original.value;
			};
			const placed = Reflect.defineProperty(client, member, {
				configurable: true,
				get: () => {
					if (this.#forwarding > 0) return read();
					this.#throwIf(this.#note(on, "get", member));
					return this.#dress(client, on, "client", member, read(), { answers: false });
				},
			});
			if (placed) taken.push({ member, original });
			else this.#cannotPlant(`${on}.${member}`, FIXED_MEMBER);
		}
		return () => {
			for (const { member, original } of taken) {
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

	#wrap(target: object, on: string, kind: Kind, wrapping: Wrapping): object {
		const recorder = this;
		const handler: ProxyHandler<object> = {
			get(inner, key) {
				const fault = recorder.#note(on, "get", key);
				if (fault && on === "reserved") recorder.#giveBack(inner, String(key));
				if (fault && kind === "answer" && key === "then") recorder.#letGo(inner, on);
				recorder.#throwIf(fault);
				return recorder.#dress(
					inner,
					on,
					kind,
					key,
					recorder.#forward(() => Reflect.get(inner, key, inner)),
					wrapping,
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
				if (fault && wrapping.fulfilled) recorder.#letGo(self, on);
				if (fault?.mode === "reject") return recorder.#rejected(fault.error);
				recorder.#throwIf(fault);
				return recorder.#call(inner, on, self, args, wrapping);
			};
		}
		const proxy = new Proxy(target, handler);
		this.#targets.set(proxy, target);
		return proxy;
	}

	/**
	 * What a read of `key` gives: a function or the client's `options` recorded too, and with `answers`, an item of a
	 * statement's answer (a row, or one statement's answer of several); anything else as it is, a row's field too. One
	 * of those that `inner` holds as a nonconfigurable, nonwritable property is given as it is, as a proxy must give
	 * that property's own value, and its path is noted in {@link unplantable}: nothing read or called of it would be
	 * recorded.
	 */
	#dress(inner: object, on: string, kind: Kind, key: PropertyKey, value: unknown, wrapping: Wrapping): unknown {
		// A function's own members (`call`, `apply`, `bind`) run it through its recording proxy already.
		if (kind === "function") return value;
		const { answers } = wrapping;
		const object = typeof value === "object" && value !== null;
		const item = kind === "answer" && object && Array.isArray(inner) && typeof key === "string" && INDEX.test(key);
		const recorded: { on: string; kind: Kind; wrapping: Wrapping } | undefined =
			typeof value === "function"
				? {
						on: `${on}.${String(key)}`,
						kind: "function",
						// An answer's `then` hands its callback the value the answer fulfills with: recorded too.
						wrapping:
							kind === "answer" && key === "then"
								? { answers, fulfilled: wrapping.fulfilled ?? (settled => settled) }
								: { answers },
					}
				: kind === "client" && key === "options" && object
					? { on: "options", kind: "options", wrapping: { answers } }
					: item
						? { on: `${on}.${key}`, kind: Array.isArray(value) ? "answer" : "row", wrapping: { answers } }
						: undefined;
		if (!recorded) return value;
		const own = Reflect.getOwnPropertyDescriptor(inner, key);
		// The read itself is recorded and planted (a trap may always throw); what it gives cannot be.
		if (own?.configurable === false && own.writable === false) {
			this.#cannotPlant(`${on}.${String(key)}`, FIXED_VALUE);
			return value;
		}
		return this.#wrap(value as object, recorded.on, recorded.kind, recorded.wrapping);
	}

	#call(fn: object, on: string, self: unknown, args: unknown[], wrapping: Wrapping): unknown {
		// The function runs on the object it was read from, never on a proxy: a driver's method reads its own slots.
		const receiver =
			(typeof self === "object" || typeof self === "function") && self !== null
				? (this.#targets.get(self) ?? self)
				: self;
		const member = on.slice(on.lastIndexOf(".") + 1);
		const { answers, fulfilled } = wrapping;
		const callback = args[0];
		const passed =
			member === "transaction" && typeof callback === "function"
				? [
						(handle: object, ...rest: unknown[]) =>
							callback(this.#wrap(handle, "transaction", "handle", { answers }), ...rest),
						...args.slice(1),
					]
				: fulfilled && typeof callback === "function"
					? [(value: unknown) => callback(fulfilled(value)), ...args.slice(1)]
					: args;
		const result = Reflect.apply(fn as (...values: unknown[]) => unknown, receiver, passed);
		// What an answer's `then` returns is a promise of the engine's, which the code under test does not read.
		if (fulfilled) return result;
		if (member === "end" && result instanceof Promise) this.#pending.push(result);
		if (answers && isObjectLike(result)) {
			return this.#wrap(result, `${on}.result`, "answer", { answers, fulfilled: this.#fulfilled(on, member) });
		}
		if (member === "reserve") {
			// A connection may be a function (Bun's is one, called as a tagged template): it is recorded all the same.
			return Promise.resolve(result).then(connection =>
				isObjectLike(connection) ? this.#wrap(connection, "reserved", "handle", { answers }) : connection,
			);
		}
		return result;
	}

	/**
	 * What the answer of the call `on` (its `member`) fulfills with, as the recorder hands it on: a statement's
	 * answer recorded as `<on>.result`, the connection `reserve()` gives as `reserved` (a function too, as Bun's
	 * is), anything else as it is.
	 */
	#fulfilled(on: string, member: string): (value: unknown) => unknown {
		if (member !== "unsafe" && member !== "reserve") return value => value;
		return value => {
			if (!isObjectLike(value)) return value;
			return member === "unsafe"
				? this.#wrap(value, `${on}.result`, "answer", { answers: true })
				: this.#wrap(value, "reserved", "handle", { answers: true });
		};
	}

	/**
	 * Take the client's `answer` (the call `on` answered) where a fault planted at its `then` (the read, or the
	 * call) kept the code under test from taking it: a rejection nobody takes is no error of the run, and a
	 * connection `reserve()` gives is released, as {@link giveBack} does for one that never reached the code.
	 */
	#letGo(answer: unknown, on: string): void {
		if (!isObjectLike(answer)) return;
		const target = this.#targets.get(answer) ?? answer;
		const reserved = on.startsWith("client.reserve.result");
		const taken = Promise.resolve(target).then(
			value => (reserved ? this.#giveBack(value, "release") : undefined),
			() => undefined,
		);
		this.#pending.push(taken);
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
		if (!isObjectLike(connection)) return;
		const target = this.#targets.get(connection) ?? connection;
		const run = Reflect.get(target, effect);
		if (typeof run !== "function") return;
		const given = Promise.resolve().then(() => run.call(target));
		this.#pending.push(given.catch(() => undefined));
	}

	/**
	 * A promise rejected with `error`, as a call planted rejecting answers, that the recorder takes itself too: one
	 * the code under test never takes is let go (see `dropped` at the head of this file), not left to the test runner.
	 */
	#rejected(error: Error): Promise<never> {
		const rejected = Promise.reject(error);
		void rejected.catch(() => undefined);
		return rejected;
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

	/** Note `path`, met at the code site running now, as one where the recorder cannot see, and `why`. */
	#cannotPlant(path: string, why: string): void {
		const line = `${path}, at ${codeSite() || "no frame"} in step "${this.step}": ${why}`;
		if (!this.unplantable.includes(line)) this.unplantable.push(line);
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
	/**
	 * What one planted run stands for. Absent, every access the first run made is planted on its own. Given, only
	 * the first access of each value it returns is ({@link censusPoint} gives each consumption point its own): a
	 * census whose scenario makes thousands of accesses at a few dozen points, and which asks only whether each
	 * point is inside the boundary, says so where it gives this.
	 */
	readonly point?: (access: ClientOccurrence) => string;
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

/**
 * Run `scenario` once, then once per access it made, with a throw (and, at a call, a rejection) planted there.
 * Rejects, naming each path, where a run met a path the recorder cannot see (see
 * {@link ClientRecorder.unplantable}): the first run's at once, before anything is planted, and a planted run's
 * once every run has ended.
 */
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
	const once = async (fault?: CensusFault, faultStep?: string) => {
		for (const spy of [...shownBy, held]) spy.mockClear();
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
		// One turn of the event loop: a callback the run's last promises queued (a log line in a late catch) has run.
		const turn = Promise.withResolvers<void>();
		setImmediate(turn.resolve);
		await turn.promise;
		const text = [
			...met.map(({ error }) => `${toError(error).message}\n${Bun.inspect(error, { depth: 8 })}`),
			...shownBy.map(spy => Bun.inspect(spy.mock.calls, { depth: 8 })),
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
		failUnseen(first.recorder.unplantable);
		const entries: CensusEntry[] = [];
		// A planted run can go where the first did not (a step's own error path): what it could not see is named too.
		const unseen = new Set<string>();
		const points = new Set<string>();
		for (const at of first.recorder.accesses) {
			if (scenario.point) {
				const point = scenario.point(at);
				if (points.has(point)) continue;
				points.add(point);
			}
			// A call is also planted rejecting, but an answer's `then`: what it returns is read by no one, so a
			// rejection there would only leave its answer unsettled.
			const rejects = at.trap === "apply" && !ANSWER_THEN.test(at.on);
			const modes: ReadonlyArray<CensusFault["mode"]> = rejects ? ["throw", "reject"] : ["throw"];
			for (const mode of modes) {
				const error = scenario.planted();
				const fault: CensusFault = { at, mode, error, fired: Promise.withResolvers<void>(), firedYet: false };
				const again = await once(fault, at.step);
				for (const line of again.recorder.unplantable) unseen.add(line);
				const route = again.hung ? "hung" : routeOf(fault.firedYet, again.shown, again.received.includes(error));
				entries.push({ ...at, mode, route, outcome: again.outcome });
			}
		}
		failUnseen([...unseen]);
		return { baseline: { outcome: first.outcome, shown: first.shown }, entries };
	} finally {
		for (const spy of [...shownBy, held]) spy.mockRestore();
	}
}

/**
 * Fail the census naming each path in `unplantable`: an access there was never recorded, so never planted, and a
 * census that went on would pass without it.
 */
function failUnseen(unplantable: readonly string[]): void {
	if (unplantable.length === 0) return;
	const paths = unplantable.length === 1 ? "1 path" : `${unplantable.length} paths`;
	const lines = unplantable.map(line => `- ${line}`).join("\n");
	throw new Error(`the census cannot see ${paths}, so it plants nothing read or called there:\n${lines}`);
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

/** An index in a path of what a call answered (`client.unsafe.result.12`), or the index read of an answer. */
const ANSWER_INDEX = /(\.result(?:\.(?:0|[1-9]\d*))*)/g;

/** {@link censusMember}, with every index of an answer's item, and an index read of an answer, as `N`. */
export function answerMember(access: Pick<ClientAccess, "on" | "trap" | "key">): string {
	const on = access.on.replace(ANSWER_INDEX, path => path.replace(/\.(?:0|[1-9]\d*)/g, ".N"));
	const key = access.on.includes(".result") && INDEX.test(access.key) ? "N" : access.key;
	return censusMember({ on, trap: access.trap, key });
}

/**
 * `<site> <member>` ({@link answerMember}): where the code under test consumed what, the same point for each row and
 * each statement's answer it reads there.
 */
export function censusPoint(access: Pick<ClientAccess, "on" | "trap" | "key" | "site">): string {
	return `${access.site} ${answerMember(access)}`;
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
