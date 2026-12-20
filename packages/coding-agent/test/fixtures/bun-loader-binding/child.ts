/**
 * Child of `bun-loader-binding.test.ts`: removes `runText` from this Bun's `bun:loader`, as a build that advertises
 * `call-site` without it lays the builtin out, before the extension loader binds the builtin, then loads
 * `<dir>/entry.mjs`. Prints one `OK <json>` line: what the builtin held before, and the load's outcome.
 *
 *   bun child.ts <dir> <legacy-pi-compat.ts>
 */
import { createRequire } from "node:module";
import * as path from "node:path";

const [dir, compatPath] = process.argv.slice(2);
const hostRequire = createRequire(import.meta.url);
const builtin = hostRequire("bun:loader");
const before = { capabilities: [...builtin.capabilities], runText: typeof builtin.runText };
delete builtin.runText;
const removed = hostRequire("bun:loader").runText === undefined;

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
