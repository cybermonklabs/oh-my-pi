// Every `SqlSessionStorage:` message is authored by the StoreError this file declares at its top level, or by a class
// of this file that extends it.
declare const logger: { warn(message: string): void };
declare function warn(message: string): void;
declare const detail: string;
declare const PREFIX: string;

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

export function author(count: number): Error[] {
	// A warning is no error, whether a method or a plain function writes it, and a message that names the store
	// elsewhere is not the store's own.
	logger.warn("SqlSessionStorage: the session table has no index on path");
	warn("SqlSessionStorage: a warning, not an error");
	logger.warn.call(logger, "SqlSessionStorage: a warning through .call");
	return [
		new StoreError("SqlSessionStorage: a write was refused"),
		new StoreError('SqlSessionStorage: a "single-quoted" message'),
		new StoreError("SqlSessionStorage: " + detail),
		new FenceLockRefused(),
		new BlobsGoneError(count),
		new LateFenceLockRefused(),
		new Error("the driver closed the connection"),
		new Error(`${PREFIX} a message that starts with an interpolation, which the rule cannot read`),
		new AggregateError([new Error("x")], "two failures, neither the store's"),
		// A constructor that builds no error, inside a StoreError, by its name, through an alias, off globalThis.
		new StoreError("SqlSessionStorage: " + detail.replace(new RegExp("SqlSessionStorage: "), "")),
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

// The store's StoreError either way a condition goes, a raw template whose `\x3a` builds no colon, a concatenation
// that spells another prefix, and one whose parts before the prefix's end are not all spelled out.
declare const flag: boolean;

export function chosen(): Error[] {
	return [
		new (flag ? StoreError : S)("SqlSessionStorage: StoreError either way"),
		new Error(String.raw`SqlSessionStorage\x3a the raw text holds no colon`),
		new Error("SqlSession" + "s: not the store's prefix"),
		new Error("SqlSession" + detail + "Storage: a prefix the source does not spell out"),
	];
}
