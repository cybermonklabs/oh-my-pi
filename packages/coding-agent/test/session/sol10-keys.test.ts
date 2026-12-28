import * as path from "node:path";
import { type BunPlugin, plugin } from "bun";

// Load the `.source` test and fixture files unchanged and register their tests in this bun:test module.
// This module runs `sol10-keys.sqlite-holder.test.ts.source`, a copy of `sol10-keys.test.ts.source`
// that differs in two places. In the SQLite delete-held-alias cases every store of one process shares that
// process's SQLite claim locks, so there the session's holder is another process that claims it with
// this checkout's store. In the Redis rename-branch-fork-release cases the rename aimed at a path is refused:
// Redis takes no ownership lease, and the session's manager has closed, so nothing of this process holds it.
const testSource = path.join(import.meta.dir, "sol10-keys.sqlite-holder.test.ts.source");
const fixtureSource = path.join(import.meta.dir, "sol8-fixture.ts.source");
const sourcePaths = [testSource, fixtureSource];
const sourceFilter = new RegExp(
	`^(?:${sourcePaths.map(file => file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})$`,
);
const originalInputs: BunPlugin = {
	name: "sol10-original-keys-inputs",
	target: "bun",
	setup(build) {
		build.onResolve({ filter: /^\.\/sol8-fixture$/ }, args => {
			if (args.importer === testSource) return { path: fixtureSource };
			return undefined;
		});
		build.onLoad({ filter: sourceFilter }, async args => ({
			contents: await Bun.file(args.path).text(),
			loader: "ts",
			resolveDir: import.meta.dir,
		}));
	},
};
plugin(originalInputs);
// A static import would run before the exact-path TypeScript loader is registered.
await import(testSource);
