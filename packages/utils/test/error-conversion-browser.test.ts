import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { runInNewContext } from "node:vm";

async function runBrowserEntry(source: string): Promise<unknown> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-error-conversion-"));
	try {
		const entry = path.join(root, "entry.ts");
		await Bun.write(entry, source);
		const build = await Bun.build({ entrypoints: [entry], target: "browser", format: "iife", minify: true });
		const [bundle] = build.outputs;
		if (!bundle) throw new Error("Missing browser bundle");
		return runInNewContext(`${await bundle.text()}\nglobalThis.result;`, { Error, TypeError, DOMException });
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
}

test("converts revoked proxies and preserves error identity in a browser bundle", async () => {
	const toErrorPath = path.resolve(import.meta.dir, "../src/type-guards.ts");
	const result = await runBrowserEntry(`import { toError } from ${JSON.stringify(toErrorPath)};
const typeError = new TypeError("browser diagnostic");
const abortError = new DOMException("stop", "AbortError");
const { proxy, revoke } = Proxy.revocable({}, {});
revoke();
globalThis.result = {
	typeErrorIdentity: toError(typeError) === typeError,
	abortErrorIdentity: toError(abortError) === abortError,
	proxyFallback: toError(proxy) instanceof Error,
};`);
	expect(result).toEqual({ typeErrorIdentity: true, abortErrorIdentity: true, proxyFallback: true });
});

test("formats thrown values in a browser bundle", async () => {
	const errorTextPath = path.resolve(import.meta.dir, "../src/error-text.ts");
	const result = await runBrowserEntry(`import { errorText } from ${JSON.stringify(errorTextPath)};
const lazyError = new Error();
Object.defineProperty(lazyError, "message", { get() { throw new SyntaxError("invalid provider response"); } });
globalThis.result = {
	typeErrorText: errorText(new TypeError("browser diagnostic")),
	abortErrorText: errorText(new DOMException("stop", "AbortError")),
	lazyFallback: errorText(lazyError).length > 0,
};`);

	expect(result).toEqual({
		typeErrorText: "TypeError: browser diagnostic",
		abortErrorText: "AbortError: stop",
		lazyFallback: true,
	});
});
