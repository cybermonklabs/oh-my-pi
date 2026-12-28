// Every `SqlSessionStorage:` message is authored by the StoreError this file declares at its top level, or by a class
// of this file that extends it, or reaches nothing that can build an error.
declare const detail: string;

export class StoreError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "StoreError";
	}
}

class FenceLockRefused extends StoreError {
	constructor() {
		super("SqlSessionStorage: a fence's lock read was refused");
	}
}

class LateFenceLockRefused extends FenceLockRefused {}

class BlobsGoneError extends LateFenceLockRefused {
	constructor(count: number) {
		super(`SqlSessionStorage: ${count} session image(s) are gone`);
	}
}

/** A message held in a constant: each place it is read hands it to the StoreError or compares it. */
const REFUSAL = "SqlSessionStorage: a write was refused by a constant";
/** A constant that is no store message, read inside a template that starts with it. */
const DRIVER = "the driver";

/** A function of this file whose parameter reaches only the StoreError. */
function refuse(message: string): StoreError {
	return new StoreError(message);
}

class Writer {
	/** A private method whose parameter reaches only the StoreError. */
	#refused(message: string): StoreError {
		return new StoreError(message);
	}

	write(): StoreError {
		return this.#refused("SqlSessionStorage: a write refused through a private method");
	}
}

export function author(count: number, error: Error): unknown[] {
	// A warning through a built-in that builds no error; a comparison with the store's message.
	console.warn("SqlSessionStorage: the session table has no index on path");
	console.warn.call(console, "SqlSessionStorage: a warning through .call");
	const refused = error.message === REFUSAL;
	return [
		refused,
		new Writer().write(),
		refuse("SqlSessionStorage: a write refused through a function of this file"),
		new StoreError("SqlSessionStorage: a write was refused"),
		new StoreError('SqlSessionStorage: a "single-quoted" message'),
		new StoreError("SqlSessionStorage: " + detail),
		new StoreError(REFUSAL),
		new FenceLockRefused(),
		new BlobsGoneError(count),
		new LateFenceLockRefused(),
		new Error("the driver closed the connection"),
		new Error(`${DRIVER} closed the connection, read through a constant`),
		new AggregateError([new Error("x")], "two failures, neither the store's"),
		// A constructor that builds no error, inside a StoreError, by its name, through an alias, off globalThis.
		new StoreError(new RegExp("SqlSessionStorage: a pattern").source),
		new StoreError(String(new R("SqlSessionStorage: (\\w+)"))),
		new StoreError(String(new Pattern("SqlSessionStorage: (\\d+)"))),
		new StoreError(new URL("SqlSessionStorage:session").protocol),
		// StoreError through an alias, and a message in a tagged template.
		new S("SqlSessionStorage: an alias of StoreError"),
		new StoreError(String.raw`SqlSessionStorage: a raw message`),
	];
}

const R = RegExp;
const { RegExp: Pattern } = globalThis;
const S = StoreError;

// The store's StoreError either way a condition goes, a raw template whose `\x3a` builds no colon (named, and
// through a constant that holds String.raw), and a concatenation that spells another prefix.
declare const flag: boolean;
const raw = String.raw;

export function chosen(): Error[] {
	return [
		new (flag ? StoreError : S)("SqlSessionStorage: StoreError either way"),
		new Error(String.raw`SqlSessionStorage\x3a the raw text holds no colon`),
		new Error(raw`SqlSessionStorage\x3a the raw text of String.raw held in a constant holds no colon`),
		new Error("SqlSession" + "s: not the store's prefix"),
	];
}

// A constructor that builds no error, read off globalThis with `?.` and held in a constant, inside a StoreError.
const Text = globalThis?.String;

export function optional(): StoreError {
	return new StoreError(Text("SqlSessionStorage: a message through String read off globalThis with ?."));
}
