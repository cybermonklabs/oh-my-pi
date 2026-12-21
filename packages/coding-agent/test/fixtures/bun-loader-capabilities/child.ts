/**
 * Child of `bun-loader-capabilities.test.ts`: lays this Bun's `bun:loader` out as a build that lacks one capability
 * does, by taking that name out of its `capabilities`, before the extension loader binds the builtin, then loads
 * `<dir>/entry.mjs`. Prints one `OK <json>` line: the capabilities the builtin held before, and the load's outcome.
 *
 *   bun child.ts <dir> <legacy-pi-compat.ts> <capability>
 */
import { createRequire } from "node:module";
import * as path from "node:path";

const [dir, compatPath, capability] = process.argv.slice(2);
const hostRequire = createRequire(import.meta.url);
const builtin = hostRequire("bun:loader");
const before: string[] = [...builtin.capabilities];
builtin.capabilities = Object.freeze(before.filter(name => name !== capability));
const removed = !hostRequire("bun:loader").capabilities.includes(capability);

// The loader must bind the builtin after the removal.
const { loadLegacyPiModule } = await import(compatPath);
let outcome: { loaded: true } | { loaded: false; message: string };
try {
	await loadLegacyPiModule(path.join(dir, "entry.mjs"));
	outcome = { loaded: true };
} catch (error) {
	outcome = { loaded: false, message: error instanceof Error ? error.message : String(error) };
}
console.log(`OK ${JSON.stringify({ before, removed, ...outcome })}`);
