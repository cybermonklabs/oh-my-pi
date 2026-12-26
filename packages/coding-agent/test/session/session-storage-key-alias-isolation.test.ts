import * as path from "node:path";
import { type BunPlugin, plugin } from "bun";

// Load the `.source` test and fixture files unchanged and register their tests in this bun:test module.
// This module runs `session-storage-key-alias-isolation.sqlite-holder.test.ts.source`, a copy of `session-storage-key-alias-isolation.test.ts.source`
// that differs only in the SQLite delete-held-alias cases: every store of one process shares that
// process's SQLite claim locks, so there the session's holder is another process that claims it with
// this checkout's store.
const testSource = path.join(import.meta.dir, "session-storage-key-alias-isolation.sqlite-holder.test.ts.source");
const fixtureSource = path.join(import.meta.dir, "session-storage-identity-fixture.ts.source");
const sourcePaths = [testSource, fixtureSource];
const sourceFilter = new RegExp(
	`^(?:${sourcePaths.map(file => file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})$`,
);
const originalInputs: BunPlugin = {
	name: "key-alias-isolation-original-inputs",
	target: "bun",
	setup(build) {
		build.onResolve({ filter: /^\.\/session-storage-identity-fixture$/ }, args => {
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
