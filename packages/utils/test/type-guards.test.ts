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
});
