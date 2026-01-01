import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { toError } from "../src/type-guards";

/** What `import()` of a package that is not installed rejects with: a ResolveMessage in Bun. */
async function missingModuleError(): Promise<unknown> {
	return import(`omp-type-guards-missing-${crypto.randomUUID()}`).then(
		() => {
			throw new Error("the import of a missing package resolved");
		},
		(error: unknown) => error,
	);
}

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

	it("preserves the ResolveMessage that an import of a missing module rejects with", async () => {
		const resolveMessage = await missingModuleError();
		if (!(resolveMessage instanceof Error)) throw new Error("the import did not reject with an Error");
		expect(resolveMessage.name).toBe("ResolveMessage");
		expect(toError(resolveMessage)).toBe(resolveMessage);
		const forged = new Proxy(resolveMessage, {});
		expect(toError(forged)).not.toBe(forged);
	});

	it("does not take a runtime error whose prototype no longer leads to Error for an error", async () => {
		// The class's own getter is a brand check on the object, not on its prototype, so it still accepts these
		// objects. Only the `instanceof Error` requirement refuses them.
		const resolveMessage = await missingModuleError();
		const cases = [
			[
				new DOMException("operation aborted", "AbortError"),
				Object.getOwnPropertyDescriptor(DOMException.prototype, "name")?.get,
			],
			[resolveMessage, Object.getOwnPropertyDescriptor(Object.getPrototypeOf(resolveMessage), "message")?.get],
		] as const;
		for (const [value, brandCheck] of cases) {
			Object.setPrototypeOf(value, Object.prototype);
			expect(value instanceof Error).toBe(false);
			expect(brandCheck?.call(value)).toEqual(expect.any(String));
			expect(toError(value)).not.toBe(value);
		}
	});

	it("preserves the BuildMessage that a failed build reports", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-type-guards-build-"));
		try {
			const entry = path.join(dir, "broken.ts");
			fs.writeFileSync(entry, "export const = ;\n");
			const result = await Bun.build({ entrypoints: [entry], throw: false });
			const [buildMessage] = result.logs;
			expect(buildMessage?.name).toBe("BuildMessage");
			expect(buildMessage).toBeInstanceOf(Error);
			expect(toError(buildMessage)).toBe(buildMessage);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
