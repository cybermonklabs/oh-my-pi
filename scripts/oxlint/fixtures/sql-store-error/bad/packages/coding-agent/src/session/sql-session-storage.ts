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
	];
}
