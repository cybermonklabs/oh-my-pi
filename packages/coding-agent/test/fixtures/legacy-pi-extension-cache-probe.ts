import { spyOn } from "bun:test";
import * as parser from "@babel/parser";
import { loadLegacyPiModule } from "../../src/extensibility/plugins/legacy-pi-compat";

const usage = "usage: legacy-pi-extension-cache-probe <entry> [--before=<entry>] [--expect-cache-hit]";
const entryPath = process.argv[2];
if (!entryPath) throw new Error(usage);
const beforePath = process.argv.find(arg => arg.startsWith("--before="))?.slice("--before=".length);

const parseSpy = spyOn(parser, "parse");
try {
	// A load of another extension first takes this process's first rank, so the entry's load
	// gets a rank that a fresh process's first load does not.
	if (beforePath) await loadLegacyPiModule(beforePath);
	const loaded = await loadLegacyPiModule(entryPath);
	if (process.argv.includes("--expect-cache-hit") && parseSpy.mock.calls.length !== 0) {
		throw new Error(`Warm extension analysis reparsed ${parseSpy.mock.calls.length} source(s)`);
	}
	const urls =
		typeof loaded === "object" && loaded !== null
			? { entry: Reflect.get(loaded, "entry"), dependency: Reflect.get(loaded, "dependency") }
			: null;
	process.stdout.write(`${JSON.stringify(urls)}\n`);
} finally {
	parseSpy.mockRestore();
}
