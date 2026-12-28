// Planted: `SqlSessionStorage:` messages authored by errors that are no StoreError, one per line.
declare const detail: string;

class StoreError extends Error {}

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
		new StoreError("SqlSessionStorage: the one site here that is right"),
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
