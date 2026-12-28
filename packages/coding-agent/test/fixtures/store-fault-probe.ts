/**
 * The SQL session store's fault gate alone, compiled as a release binary by sql-store-fault.test.ts: prints the
 * fault `PI_SESSION_STORE_FAULT` selects (`none` for none), or the refusal on stderr with exit 1, as `omp`'s start
 * does.
 */
import { storeFault } from "../../src/session/sql-store-fault";

try {
	process.stdout.write(`${storeFault() ?? "none"}\n`);
} catch (error) {
	process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exit(1);
}
