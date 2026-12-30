import { describe, expect, it } from "bun:test";
import * as utils from "../src/index";

describe("errorText", () => {
	it.each<[string, unknown]>([
		["a string", "failure"],
		["a number", 42],
		["null", null],
		["undefined", undefined],
		["a symbol", Symbol("x")],
		["an Error", new Error("failure")],
		["an Error subclass", new TypeError("failure")],
		["a DOMException", new DOMException("stop", "AbortError")],
		["an object with toString", { toString: () => "diagnostic" }],
		["an array", [1, "x"]],
	])("matches String for %s", (_label, value) => {
		expect(utils.errorText(value)).toBe(String(value));
	});

	const { proxy, revoke } = Proxy.revocable({}, {});
	revoke();
	const lazyError = new Error();
	Object.defineProperty(lazyError, "message", {
		get() {
			throw new SyntaxError("response body is invalid");
		},
	});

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
		["an Error with a throwing message getter", lazyError],
	])("returns non-empty text for %s", (_label, value) => {
		let text: string | undefined;
		expect(() => {
			text = utils.errorText(value);
		}).not.toThrow();
		expect(typeof text).toBe("string");
		expect(text).not.toBe("");
	});

	it("includes the diagnostic from a once-only message getter", () => {
		const diagnostic = "original diagnostic";
		const error = new Error();
		let read = false;
		Object.defineProperty(error, "message", {
			get() {
				if (read) throw new Error("diagnostic already consumed");
				read = true;
				return diagnostic;
			},
		});
		expect(utils.errorText(error)).toContain(diagnostic);
	});

	it("converts a value after the global String is replaced", () => {
		const original = globalThis.String;
		const value = { toString: () => "ok" };
		let result: string;
		try {
			Reflect.set(globalThis, "String", () => {
				throw new Error("global String called");
			});
			result = utils.errorText(value);
		} finally {
			globalThis.String = original;
		}
		expect(result).toBe("ok");
	});
});
