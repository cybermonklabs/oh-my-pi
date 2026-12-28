import { describe, expect, it } from "bun:test";
import { toError } from "../src/type-guards";

describe("toError", () => {
	it("preserves an Error and converts ordinary thrown values to a message", () => {
		const error = new Error("failure");
		expect(toError(error)).toBe(error);
		expect(toError("failure").message).toBe("failure");
	});

	it("preserves the cause when a thrown value cannot be inspected or converted to text", () => {
		const proxy = Proxy.revocable({}, {});
		proxy.revoke();
		const throwingCoercion = {
			[Symbol.toPrimitive]() {
				throw new TypeError("cannot be converted to text");
			},
		};
		const forgedError = new Proxy(
			{},
			{
				getPrototypeOf: () => Error.prototype,
				get() {
					throw new TypeError("cannot read error fields");
				},
			},
		);
		for (const value of [Object.create(null), throwingCoercion, proxy.proxy, forgedError]) {
			const error = toError(value);
			expect(error).toBeInstanceOf(Error);
			expect(error.cause).toBe(value);
		}
	});

	it("preserves a DOMException, such as the AbortError an aborted signal throws", () => {
		const abort = new DOMException("operation aborted", "AbortError");
		expect(toError(abort)).toBe(abort);
		const controller = new AbortController();
		controller.abort();
		expect(toError(controller.signal.reason)).toBe(controller.signal.reason);
	});

	it("does not take a Proxy of a DOMException for an error", () => {
		const forgedAbort = new Proxy(new DOMException("operation aborted", "AbortError"), {});
		expect(toError(forgedAbort)).not.toBe(forgedAbort);
	});
});
