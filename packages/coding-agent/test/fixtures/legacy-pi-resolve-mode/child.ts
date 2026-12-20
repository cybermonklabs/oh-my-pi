/**
 * Child of `legacy-pi-resolve-mode.test.ts`: loads `<dir>/entry.mjs` natively or through the loader, then makes
 * one owned require of `#cond.js` from the graph CommonJS file `owner.cjs`. A user `file` resolve hook, installed
 * before the load, does two pieces of resolving work at that request's offer, before Bun resolves it: host code
 * requires `late.mjs` by its plain path, whose own text imports `#cond.js`, and `owner.cjs` makes a nested owned
 * require of `#inner.js`. Each alias maps the `import` and `require` conditions to files that name them, so each
 * value names the mode that resolved its request. Prints one `OK <json>` line.
 *
 *   bun child.ts <native|loader> <dir> <legacy-pi-compat.ts>
 */
import { createRequire } from "node:module";
import * as path from "node:path";

interface Owner {
	requireCond(): string;
	requireInner(): string;
}

const [mode, dir, compatPath] = process.argv.slice(2);
const hostRequire = createRequire(import.meta.url);
let armed = false;
let late: unknown = null;
let inner: unknown = null;

Bun.plugin({
	name: "resolve-mode-user",
	setup(build) {
		build.onResolve({ filter: /^#(?:cond|inner)\.js$/, namespace: "file" }, () => {
			if (armed) {
				armed = false;
				late = hostRequire(path.join(dir, "late.mjs")).late;
				inner = namespace.owned.requireInner();
			}
			return undefined;
		});
	},
});

let namespace: { imported: string[]; owned: Owner };
if (mode === "loader") {
	// The loader's path is an argument, and the native twin never evaluates it.
	const { installLegacyPiSpecifierShim, loadLegacyPiModule } = await import(compatPath);
	installLegacyPiSpecifierShim();
	namespace = (await loadLegacyPiModule(path.join(dir, "entry.mjs"))) as typeof namespace;
} else {
	namespace = await import(path.join(dir, "entry.mjs"));
}
armed = true;
const outer = namespace.owned.requireCond();
console.log(`OK ${JSON.stringify({ imported: namespace.imported, late, inner, outer })}`);
