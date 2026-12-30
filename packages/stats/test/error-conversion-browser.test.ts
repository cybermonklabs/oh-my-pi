import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { runInNewContext } from "node:vm";
import { clientBundlePlugins } from "../src/client-bundle";

test("converts thrown values in the stats browser bundle", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-stats-error-conversion-"));
	try {
		const entry = path.join(root, "entry.ts");
		const toErrorPath = path.resolve(import.meta.dir, "../../utils/src/type-guards.ts");
		const errorTextPath = path.resolve(import.meta.dir, "../../utils/src/error-text.ts");
		await Bun.write(
			entry,
			`import { isProxy } from "node:util/types";
import { toError } from ${JSON.stringify(toErrorPath)};
import { errorText } from ${JSON.stringify(errorTextPath)};
const typeError = new TypeError("browser diagnostic");
const abortError = new DOMException("stop", "AbortError");
globalThis.result = {
	shimRecognizesPlainError: isProxy(typeError) === false,
	typeErrorIdentity: toError(typeError) === typeError,
	abortErrorIdentity: toError(abortError) === abortError,
	typeErrorText: errorText(typeError),
	abortErrorText: errorText(abortError),
};`,
		);
		const build = await Bun.build({
			entrypoints: [entry],
			target: "browser",
			format: "iife",
			plugins: clientBundlePlugins,
		});
		const [bundle] = build.outputs;
		if (!bundle) throw new Error("Missing stats browser bundle");
		const result: unknown = runInNewContext(`${await bundle.text()}\nglobalThis.result;`, {
			Error,
			TypeError,
			DOMException,
		});
		expect(result).toEqual({
			shimRecognizesPlainError: true,
			typeErrorIdentity: true,
			abortErrorIdentity: true,
			typeErrorText: String(new TypeError("browser diagnostic")),
			abortErrorText: String(new DOMException("stop", "AbortError")),
		});
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});
