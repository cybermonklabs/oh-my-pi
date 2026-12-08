import * as path from "node:path";
import { type BunPlugin, plugin } from "bun";

// Keep the reviewers' original inputs immutable while registering their tests in this bun:test module. The
// reviewers' source stays byte for byte in `sol10-optimistic-move.test.ts.source`; this module runs its recorded
// adaptation, `sol10-optimistic-move.sqlite-peer.test.ts.source`, which changes only the SQLite case: in one process
// every store's SQLite calls on a database file share one queue, so a pause inside the case's store holds the peer's
// destination write behind it, and that case's peer is another process that writes with this checkout's store.
const testSource = path.join(import.meta.dir, "sol10-optimistic-move.sqlite-peer.test.ts.source");
const fixtureSource = path.join(import.meta.dir, "sol8-fixture.ts.source");
const sourcePaths = [testSource, fixtureSource];
const sourceFilter = new RegExp(
	`^(?:${sourcePaths.map(file => file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})$`,
);
const originalInputs: BunPlugin = {
	name: "sol10-original-optimistic-move-inputs",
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
