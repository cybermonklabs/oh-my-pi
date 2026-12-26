import * as path from "node:path";
import { type BunPlugin, plugin } from "bun";

// Load the `.source` test and fixture files unchanged and register their tests in this bun:test module.
// This module runs `session-move-optimistic-destination-race.sqlite-peer.test.ts.source`, a copy of
// `session-move-optimistic-destination-race.test.ts.source` that differs only in the SQLite case: in one process every store's SQLite
// calls on a database file share one queue, so a pause inside the case's store holds the peer's destination write
// behind it, and that case's peer is another process that writes with this checkout's store.
const testSource = path.join(import.meta.dir, "session-move-optimistic-destination-race.sqlite-peer.test.ts.source");
const fixtureSource = path.join(import.meta.dir, "session-storage-identity-fixture.ts.source");
const sourcePaths = [testSource, fixtureSource];
const sourceFilter = new RegExp(
	`^(?:${sourcePaths.map(file => file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})$`,
);
const originalInputs: BunPlugin = {
	name: "optimistic-move-original-inputs",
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
