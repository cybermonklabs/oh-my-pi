/**
 * Staging-only faults of the SQL session store's PostgreSQL lease, for the
 * controls of INFRA-9495's `v-lease` and pre-thaw cases: a store run with one
 * of them breaks its lease in that one way, so a case that passes against it
 * does not check what it claims to.
 *
 * - `no_fence`: a write's fence passes whatever the lease row says, so a
 *   stale writer's write commits after another holder took the session over.
 * - `session_match`: the lease is matched by session, not holder: a claim
 *   takes a live lease another holder keeps, fences, heartbeats and releases
 *   pass for any holder of the session, and `readLease` (so `omp session
 *   store-check`) names the reading store's own holder.
 * - `client_time`: the lease's clock is the client's (`Date.now()`), not the
 *   database's: heartbeats, expiry tests and the read's expiry and `readAt`
 *   follow the client's clock.
 *
 * `PI_SESSION_STORE_FAULT` names the fault. It takes effect only in a staging
 * test image: a source tree whose build wrote {@link STORE_FAULT_MARKER}
 * beside this module. Nothing else holds that file: git ignores it, the npm
 * package's files leave it out, and a compiled binary or the npm bundle has no
 * such file beside its modules. Anywhere else a set variable, an empty one
 * included, refuses start, naming the variable; it is never ignored.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const STORE_FAULTS = ["no_fence", "session_match", "client_time"] as const;
export type StoreFault = (typeof STORE_FAULTS)[number];

/** The variable that names the store fault of a staging test image's run. */
const STORE_FAULT_VARIABLE = "PI_SESSION_STORE_FAULT";

/** The file a staging test image's build writes beside this module so its runs may take a store fault; its contents are not read. */
const STORE_FAULT_MARKER = "sql-store-fault.image";

function isStoreFault(value: string): value is StoreFault {
	return (STORE_FAULTS as readonly string[]).includes(value);
}

/**
 * The store fault {@link STORE_FAULT_VARIABLE} names, `undefined` when it is
 * unset. Throws, naming the variable, when it is set outside a staging test
 * image, an empty value included, and when it names no fault: a set variable
 * never runs as a clean store.
 */
export function storeFault(): StoreFault | undefined {
	const value = process.env.PI_SESSION_STORE_FAULT;
	if (value === undefined) return undefined;
	// Not a staging test image: its build did not write the marker beside this module.
	if (!fs.existsSync(path.join(import.meta.dir, STORE_FAULT_MARKER))) {
		throw new Error(
			`${STORE_FAULT_VARIABLE} is set (${JSON.stringify(value)}), but this omp is no staging test image and its SQL session store has no fault path; unset ${STORE_FAULT_VARIABLE}`,
		);
	}
	if (!isStoreFault(value)) {
		throw new Error(`${STORE_FAULT_VARIABLE} is ${JSON.stringify(value)}, not one of ${STORE_FAULTS.join(", ")}`);
	}
	return value;
}
