/**
 * NC-REVISION probe for `legacy-pi-native-kind.test.ts`: loads one extension entry with the
 * public loader in a fresh process, whose environment points the persistent parse cache at
 * a test-owned directory, and prints the entry's `result` and every source text that the
 * parser read. An empty `parsed` list is a warm load.
 */
import { spyOn } from "bun:test";
import { createRequire } from "node:module";
import * as path from "node:path";
import { loadLegacyPiModule } from "../../../src/extensibility/plugins/legacy-pi-compat";

const entry = process.argv[2];
if (!entry) throw new Error("usage: parse-cache-probe <entry>");
// The loader requires the parser at each parse, so the spy goes on the exports object it requires.
const loaderFile = path.join(import.meta.dir, "../../../src/extensibility/plugins/legacy-pi-compat.ts");
const babel: { parse: (source: string, options?: unknown) => unknown } = createRequire(loaderFile)("@babel/parser");
const parseSpy = spyOn(babel, "parse");
try {
	let outcome: { result: unknown } | { error: string };
	try {
		outcome = { result: Reflect.get(Object(await loadLegacyPiModule(entry)), "result") };
	} catch (error) {
		outcome = { error: String(error) };
	}
	const parsed = parseSpy.mock.calls.map(call => String(call[0]));
	process.stdout.write(`${JSON.stringify({ ...outcome, parsed })}\n`);
} finally {
	parseSpy.mockRestore();
}
