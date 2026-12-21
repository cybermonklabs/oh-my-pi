/**
 * Child of `legacy-pi-module-field-site.test.ts`: registers a user `onLoad` hook that serves each
 * `<dir>/hooked.mjs` the contents that `<spec.json>` names for it, as a string or as bytes and with the loader it
 * names, loads each `<dir>/index.mjs` through the extension loader, and prints one `OK <json>` line: what each
 * entry exports, by directory.
 *
 *   bun hook-child.ts <spec.json> <legacy-pi-compat.ts>
 */
import * as fs from "node:fs";
import * as path from "node:path";

interface HookedText {
	readonly dir: string;
	readonly contents: string;
	readonly bytes: boolean;
	readonly loader: "js" | "ts";
}

const [specPath, compatPath] = process.argv.slice(2);
const texts: HookedText[] = JSON.parse(fs.readFileSync(specPath, "utf8"));
const byPath = new Map(texts.map(text => [path.join(text.dir, "hooked.mjs"), text]));
Bun.plugin({
	name: "module-field-site-hook",
	setup(build) {
		build.onLoad({ filter: /[\\/]hooked\.mjs$/ }, args => {
			const text = byPath.get(args.path);
			if (!text) return undefined;
			return {
				contents: text.bytes ? new TextEncoder().encode(text.contents) : text.contents,
				loader: text.loader,
			};
		});
	},
});
// The loader under test, named at run time.
const { loadLegacyPiModule } = await import(compatPath);
const outcomes: Record<string, unknown> = {};
for (const { dir } of texts) {
	const { default: _, ...exported } = await loadLegacyPiModule(path.join(dir, "index.mjs"));
	outcomes[dir] = exported;
}
console.log(`OK ${JSON.stringify(outcomes)}`);
