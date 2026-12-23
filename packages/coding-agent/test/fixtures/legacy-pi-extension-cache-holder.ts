/**
 * Opens the legacy extension parse cache through its checked database path, writes `READY`, and
 * keeps the cache open until stdin closes.
 */
import { __isExtensionParseCacheAvailableForTests } from "../../src/extensibility/plugins/legacy-pi-compat";

if (!__isExtensionParseCacheAvailableForTests()) throw new Error("the holder could not open the parse cache");
process.stdout.write("READY\n");
for await (const _ of process.stdin) {
	// Hold the cache until the test closes stdin.
}
