import { describe, expect, it } from "bun:test";
import { findErrors, safeErrorMessage, toError } from "../src/type-guards";

function expectFallback(error: Error | undefined, input: unknown, errorConstructor: ErrorConstructor) {
	let message: string | undefined;
	expect(() => {
		message = error?.message;
	}).not.toThrow();
	expect(error).not.toBe(input);
	expect(error).toBeInstanceOf(errorConstructor);
	expect(typeof message).toBe("string");
	expect(message).not.toBe("");
}

describe("toError", () => {
	const { proxy, revoke } = Proxy.revocable({}, {});
	revoke();

	it.each<[string, unknown]>([
		["a null-prototype object", Object.create(null)],
		[
			"an object with a throwing toString",
			{
				toString() {
					throw new Error("toString failed");
				},
			},
		],
		[
			"an object with a throwing Symbol.toPrimitive",
			{
				[Symbol.toPrimitive]() {
					throw new Error("Symbol.toPrimitive failed");
				},
			},
		],
		["a revoked Proxy", proxy],
	])("returns a fallback Error for %s", (_label, value) => {
		let error: Error | undefined;
		expect(() => {
			error = toError(value);
		}).not.toThrow();
		expectFallback(error, value, Error);
	});

	it("does not throw when a Proxy revokes itself during instanceof", () => {
		const { proxy, revoke } = Proxy.revocable(
			{},
			{
				getPrototypeOf() {
					revoke();
					return Error.prototype;
				},
			},
		);
		expect(() => {
			toError(proxy);
		}).not.toThrow();
	});

	it("returns a fallback Error when coercion replaces the global Error constructor", () => {
		const originalError = globalThis.Error;
		const value = {
			toString() {
				Reflect.set(globalThis, "Error", undefined);
				throw new originalError("toString failed");
			},
		};
		let error: Error | undefined;
		expect(() => {
			try {
				error = toError(value);
			} finally {
				globalThis.Error = originalError;
			}
		}).not.toThrow();
		expectFallback(error, value, originalError);
	});

	it("preserves the identity of an Error", () => {
		const error = new Error("failure");
		expect(toError(error)).toBe(error);
	});

	it.each<[string, unknown]>([
		["string", "failure"],
		["number", 42],
		["symbol", Symbol("x")],
		["undefined value", undefined],
	])("wraps a %s with its string value as the message", (_label, value) => {
		const error = toError(value);
		expect(error).toBeInstanceOf(Error);
		expect(error.message).toBe(String(value));
	});

	it("preserves the identity of an Error subclass instance", () => {
		const error = new TypeError("failure");
		expect(toError(error)).toBe(error);
	});

	it("leaves a once-only Error message getter for the caller", () => {
		class DiagnosticError extends Error {}
		const diagnostic = "original diagnostic";
		const error = new DiagnosticError();
		let read = false;
		Object.defineProperty(error, "message", {
			get() {
				if (read) throw new Error("diagnostic already consumed");
				read = true;
				return diagnostic;
			},
		});
		const result = toError(error);
		expect(result.message).toBe(diagnostic);
		expect(result).toBe(error);
	});

	it("preserves a native Error with a throwing message getter", () => {
		const error = new Error();
		Object.defineProperty(error, "message", {
			get() {
				throw new SyntaxError("response body is invalid");
			},
		});
		expect(toError(error)).toBe(error);
	});

	it("converts a value after the global String is replaced", () => {
		const original = globalThis.String;
		const value = {
			toString() {
				return "ok";
			},
		};
		let result: Error;
		try {
			Reflect.set(globalThis, "String", () => {
				throw new Error("global String called");
			});
			result = toError(value);
		} finally {
			globalThis.String = original;
		}
		expect(result).toBeInstanceOf(Error);
		expect(result.message).toBe("ok");
	});

	it("preserves the identity of an AggregateError", () => {
		const error = new AggregateError([new Error("failure")], "aggregate");
		expect(toError(error)).toBe(error);
	});

	it("preserves the identity and name of a DOMException", () => {
		const error = new DOMException("stop", "AbortError");
		const result = toError(error);
		expect(result).toBe(error);
		expect(result.name).toBe("AbortError");
	});
});

/** An Error whose `message` getter throws. */
function unreadableError(): Error {
	const error = new Error();
	Object.defineProperty(error, "message", {
		get() {
			throw new Error("reading the message failed");
		},
	});
	return error;
}

describe("safeErrorMessage", () => {
	it("reads an Error's message and a thrown value's text", () => {
		expect(safeErrorMessage(new Error("failure"))).toBe("failure");
		expect(safeErrorMessage("plain text")).toBe("plain text");
	});

	it("does not throw when reading the message throws", () => {
		expect(safeErrorMessage(unreadableError())).toBe("(the error's message could not be read)");
	});
});

describe("findErrors", () => {
	class Wanted extends Error {}
	const isWanted = (candidate: unknown) => candidate instanceof Wanted;

	it("finds the error itself", () => {
		const wanted = new Wanted("itself");
		expect(findErrors(wanted, isWanted)).toEqual([wanted]);
	});

	it("finds errors inside AggregateErrors at any depth, in order", () => {
		const first = new Wanted("first");
		const second = new Wanted("second");
		const error = new AggregateError([new Error("other"), first, new AggregateError([second], "inner")], "outer");
		const found = findErrors(error, isWanted);
		expect(found).toHaveLength(2);
		expect(found[0]).toBe(first);
		expect(found[1]).toBe(second);
	});

	it("finds an error in a cause chain, and in an AggregateError's cause after its errors", () => {
		const deep = new Wanted("deep");
		const chained = new Error("outer", { cause: new Error("middle", { cause: deep }) });
		expect(findErrors(chained, isWanted)).toEqual([deep]);
		const inErrors = new Wanted("in errors");
		const inCause = new Wanted("in cause");
		const found = findErrors(new AggregateError([inErrors], "both", { cause: inCause }), isWanted);
		expect(found).toHaveLength(2);
		expect(found[0]).toBe(inErrors);
		expect(found[1]).toBe(inCause);
	});

	it("does not search inside a match", () => {
		const outer = new Wanted("outer", { cause: new Wanted("inner") });
		expect(findErrors(outer, isWanted)).toEqual([outer]);
	});

	it("finds nothing in an error that holds no match", () => {
		expect(findErrors(new AggregateError([new Error("a")], "b", { cause: "c" }), isWanted)).toEqual([]);
		expect(findErrors(undefined, isWanted)).toEqual([]);
	});

	it("ends on a cycle, and does not throw on unreadable values or a check that throws", () => {
		const wanted = new Wanted("past the cycle");
		const looped = new Error("looped");
		const aggregate = new AggregateError([looped, wanted], "cycle");
		looped.cause = aggregate;
		expect(findErrors(aggregate, isWanted)).toEqual([wanted]);
		const unreadable = new Error("unreadable cause");
		Object.defineProperty(unreadable, "cause", {
			get() {
				throw new Error("reading the cause failed");
			},
		});
		const { proxy, revoke } = Proxy.revocable({}, {});
		revoke();
		const mixed = new AggregateError([unreadable, proxy, unreadableError(), wanted], "mixed");
		const found = findErrors(mixed, candidate => {
			if (candidate === proxy) throw new Error("the check failed");
			return isWanted(candidate);
		});
		expect(found).toEqual([wanted]);
	});
});
