/**
 * Child of `legacy-pi-key-split.test.ts`: registers a user `onResolve` hook that logs each call, loads
 * `<root>/ext/index.ts` through the extension loader, and prints one `OK <json>` line: the hook's calls and the
 * value that the entry exports.
 *
 *   bun hook-importer.ts <root> <legacy-pi-compat.ts>
 */
import * as path from "node:path";

const [root, compatPath] = process.argv.slice(2);
const calls: Array<[specifier: string, importer: string]> = [];
Bun.plugin({
	name: "key-split-hook-log",
	setup(build) {
		build.onResolve({ filter: /.*/ }, args => {
			calls.push([args.path, args.importer]);
			return undefined;
		});
	},
});
// The loader under test, named at run time.
const { loadLegacyPiModule } = await import(compatPath);
const loaded = await loadLegacyPiModule(path.join(root, "ext", "index.ts"));
console.log(`OK ${JSON.stringify({ calls, value: loaded.value })}`);
