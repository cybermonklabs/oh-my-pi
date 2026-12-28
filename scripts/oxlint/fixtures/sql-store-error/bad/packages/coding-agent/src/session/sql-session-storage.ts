// Planted: errors the store throws or builds that the rule does not list, and its prefix spelled outside its
// factory. Rounds 1 to 5 found each row's form; round 6 reads the store by an allowlist.
import { toError } from "@oh-my-pi/pi-utils";
import { SessionWriteConflictError } from "./elsewhere";
import { SessionReadConflictError } from "./session-storage";
import { STORE_NAME, ZzStoreFailure } from "./zz-store-words";

declare const detail: string;

/** The one factory of store messages: it writes the prefix before the text it is given. */
class StoreError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(`SqlSessionStorage: ${message}`, options);
	}
}

class Refused extends Error {
	constructor() {
		super("SqlSessionStorage: a subclass of Error, not of StoreError");
	}
}

class Middle extends Error {}

class Leaf extends Middle {
	constructor() {
		super("SqlSessionStorage: two steps from Error, none through StoreError");
	}
}

// An alias of Error: the declaration is no finding, each error it authors is.
const E = Error;

export function author(): Error[] {
	return [
		new StoreError("the one site here that is right"),
		new Error("SqlSessionStorage: a bare Error"),
		new Error('SqlSessionStorage: a bare Error, "single-quoted"'),
		new TypeError(`SqlSessionStorage: a TypeError from a template ${detail}`),
		new Error("SqlSessionStorage: a bare Error, concatenated " + detail),
		new AggregateError([new Error("x")], "SqlSessionStorage: an AggregateError's message"),
		new Refused(),
		new Leaf(),
		new globalThis.Error("SqlSessionStorage: an Error read off globalThis"),
		Error("SqlSessionStorage: an Error called without new"),
		globalThis.Error("SqlSessionStorage: an Error read off globalThis, called without new"),
		new E("SqlSessionStorage: an alias of Error"),
		E("SqlSessionStorage: an alias of Error, called without new"),
		new AE([new Error("x")], "SqlSessionStorage: an AggregateError through an alias"),
		AE([], "SqlSessionStorage: an AggregateError through an alias, called without new"),
		new SuppressedError(new Error("x"), new Error("y"), "SqlSessionStorage: a SuppressedError's message"),
		new Agg([], "SqlSessionStorage: a subclass of AggregateError"),
		F("SqlSessionStorage: an alias of an alias, called without new"),
		D("SqlSessionStorage: Error destructured off globalThis, called without new"),
		A("SqlSessionStorage: Error assigned to a let, called without new"),
		Error.call(undefined, "SqlSessionStorage: Error through .call"),
		Error.apply(undefined, ["SqlSessionStorage: Error through .apply"]),
		Error.bind(undefined)("SqlSessionStorage: Error through .bind"),
		(0, Error)("SqlSessionStorage: Error through a comma"),
		new Error(String.raw`SqlSessionStorage: a message in a tagged template`),
	];
}

// Bound below the function that uses them, so the lines above keep their numbers.
const AE = AggregateError;
const F = E;
const { Error: D } = globalThis;
let A: ErrorConstructor;
A = Error;

class Agg extends AggregateError {}

class AggSuper extends AggregateError {
	constructor() {
		super([], "SqlSessionStorage: a subclass of AggregateError, its own message");
	}
}

// Below the rows above, so they keep their lines: a class of its own also called StoreError, a global of that name,
// constructors chosen by a condition or a logical operator, and the prefix split over a concatenation.
declare const flag: boolean;
const C = flag ? Error : TypeError;
const L = globalThis.Error ?? Error;

export function shadowed(): Error {
	class StoreError extends Error {}
	return new StoreError("SqlSessionStorage: a class of its own that is also called StoreError");
}

export function chosen(): Error[] {
	return [
		new (globalThis as unknown as { StoreError: ErrorConstructor }).StoreError(
			"SqlSessionStorage: a global StoreError",
		),
		(flag ? Error : TypeError)("SqlSessionStorage: a constructor chosen by a condition, called without new"),
		C("SqlSessionStorage: a const chosen by a condition, called without new"),
		L("SqlSessionStorage: a const chosen by ??, called without new"),
		(globalThis.Error || Error)("SqlSessionStorage: a constructor chosen by ||, called without new"),
		(Error && TypeError)("SqlSessionStorage: a constructor chosen by &&, called without new"),
		new (flag ? StoreError : Error)("SqlSessionStorage: a condition that can be StoreError or Error"),
		new Error("SqlSession" + "Storage: the prefix split over a concatenation"),
		new Error("SqlSession" + `Storage: the prefix split over a concatenation, then ${detail}`),
	];
}

// Round 5, below the rows above so they keep their lines: what the rule cannot prove is a finding. A constructor it
// cannot resolve, a message it cannot read, and a place a store message reaches that it does not follow.
declare const logger: { warn(message: string): void };
declare function warn(message: string): void;
declare function make(message: string): Error;
declare function read(): string;
declare function tag(strings: TemplateStringsArray, ...values: unknown[]): string;
declare const PREFIX: string;
declare const args: [string];
const B = Error.bind(undefined);
const errors = { E: Error };
const globals = globalThis;
const Failure = globals.Error;
const O = globalThis?.Error;
let DA: ErrorConstructor;
({ Error: DA } = globalThis);
let NA: ErrorConstructor | undefined;
NA ??= Error;
let held = "SqlSessionStorage: a message held by a name that is not followed into make";
export const EXPORTED = "SqlSessionStorage: a message the module exports";

function relay(message: string): Error {
	return make(message);
}

function text(): string {
	return "SqlSessionStorage: a message a function returns";
}

export function unproven(message: string): unknown[] {
	return [
		B("SqlSessionStorage: a bound Error held in a const, without new"),
		errors.E("SqlSessionStorage: an Error held by an object, without new"),
		Failure("SqlSessionStorage: Error read off an alias of globalThis, without new"),
		O("SqlSessionStorage: Error read off globalThis with ?., held in a const, without new"),
		(globalThis?.Error)("SqlSessionStorage: Error read off globalThis with ?., without new"),
		DA("SqlSessionStorage: Error given by a destructuring assignment, without new"),
		NA!("SqlSessionStorage: Error given by ??=, without new"),
		logger.warn("SqlSessionStorage: a declared logger is not proven to build no error"),
		warn("SqlSessionStorage: a declared function is not proven to build no error"),
		logger.warn.call(logger, "SqlSessionStorage: a declared logger through .call"),
		make(held),
		new Error("SqlSessionStorage: ".concat(message)),
		new Error(`${PREFIX} a message that starts with an interpolation the rule cannot read`),
		new Error("SqlSession" + message + "Storage: a prefix split around a part the rule cannot read"),
		new Error(message),
		new Error(read()),
		new Error(tag`SqlSessionStorage: a message under a tag that is not String.raw`),
		new Error(tag`a message under a tag that is not String.raw, ${message}`),
		Error.apply(undefined, args),
		Error`SqlSessionStorage: Error as a tag`,
		{ message: "SqlSessionStorage: a message held by an object" },
	];
}

export function thrown(): never {
	throw "SqlSessionStorage: a string thrown, which is no StoreError";
}

export function relayed(): Error {
	return relay("SqlSessionStorage: a message a function of this file hands to make");
}

// A name bound to the StoreError, then written other than by a plain `=`: what such a write gives is not followed,
// so the name is unresolved, though its declaration is the StoreError.
let Rebound: typeof StoreError | ErrorConstructor = StoreError;
({ Error: Rebound } = globalThis);
let Narrowed: typeof StoreError | ErrorConstructor = StoreError;
Narrowed &&= Error;

export function rewritten(): Error[] {
	return [
		new Rebound("SqlSessionStorage: StoreError rebound by a destructuring assignment"),
		new Narrowed("SqlSessionStorage: StoreError rebound by &&="),
	];
}

// Round 6: the store module is read by an allowlist. Each row below is a form the readers found, or one the lists
// leave out, written without the prefix unless the row is about the prefix.
declare const key: string;
declare const work: Promise<void>;
declare function make(message: string): Error;
const NAME = "SqlSessionStorage";
const STOP = new StoreError("a stop thrown through a name");
class Returns {
	constructor() {
		return new StoreError("a constructor that returns an error");
	}
}

export async function listed(): Promise<unknown[]> {
	return [
		await Promise.reject("SqlSessionStorage: SQLite answered PRAGMA data_version with no row"),
		await Promise.reject("SQLite answered PRAGMA data_version with no row"),
		await Promise.reject(new Error("a rejection with a built-in error")),
		new ZzStoreFailure(`${STORE_NAME}: an imported class handed an imported name`),
		new Error({ __proto__: { toString: () => String.fromCharCode(83) + " marker" } } as unknown as string),
		new Error(String.fromCharCode(83, 113, 108) + " marker"),
		new globalThis[key]("a constructor read off the global object by a computed key"),
		new SessionWriteConflictError("p", 1, 2),
		new Middle(),
		new Returns(),
		new Date(),
		new Promise<void>(resolve => resolve()),
		new AggregateError([], "an AggregateError with no cause"),
		new AggregateError([], "an AggregateError whose cause is no StoreError", { cause: make("x") }),
		new (flag ? StoreError : Error)("a constructor chosen by a condition"),
		new StoreError("x").constructor("a constructor read off an error"),
		Reflect.construct(StoreError, ["Reflect builds what it is handed"]),
		structuredClone(STOP),
		new Function("return 1"),
		Error.prepareStackTrace,
		globalThis.Error,
		new SessionReadConflictError("SqlSessionStorage: a listed class handed the prefix"),
		new StoreError(`${NAME}: the store's name held in a constant`),
		"SqlSessionStorage : the store's name before a spaced colon",
	];
}

export function thrown(kind: number): void {
	const { promise, reject: fail } = Promise.withResolvers<void>();
	const { reject } = Promise.withResolvers<void>();
	switch (kind) {
		case 0:
			throw "SQLite answered PRAGMA data_version with no row";
		case 1:
			throw make("an unlisted function");
		case 2:
			throw STOP;
		case 3:
			throw flag ? new StoreError("a") : new StoreError("b");
		case 4:
			throw new ZzStoreFailure("SqlSessionStorage: an imported class handed the prefix");
		case 5:
			try {
				void promise;
			} catch (err) {
				err = new StoreError("a rethrow of a written name");
				throw err;
			}
			return;
		case 6:
			try {
				void promise;
			} catch ({ cause }) {
				throw cause;
			}
			return;
		case 7:
			void work.then(err => {
				throw err;
			});
			return;
		case 8:
			fail("a reject under another name");
			return;
		case 9:
			[kind].forEach(reject);
			return;
		case 10:
			throw toError(`${STORE_NAME}: toError handed an imported name`);
		default:
			reject("a reject of no error");
	}
}

// Round 6: forms the store does not use, so the rule allows none of them: `Error.captureStackTrace`, a member of the
// global object that is no error builder, and a `reject` handed on uncalled.
export function unused(): void {
	const { reject } = Promise.withResolvers<void>();
	Error.captureStackTrace(STOP);
	globalThis.queueMicrotask(() => {});
	void work.then(undefined, reject);
}
