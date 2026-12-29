/**
 * Staging-only fault builds of the SQL session store's PostgreSQL lease, for
 * the controls of INFRA-9495's `v-lease` and pre-thaw cases: a binary built
 * with one of these flags breaks the lease in that one way, so a case that
 * passes against it does not check what it claims to.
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
 * A compiled build takes its flag only from its build (scripts/compile-binary.ts
 * compiles `process.env.PI_SESSION_STORE_FAULT` in, empty unless the build names
 * a fault, and refuses a fault in a release build), so no running environment
 * can turn one on in a release. Run from source, the variable is read as set.
 */

export const STORE_FAULTS = ["no_fence", "session_match", "client_time"] as const;
export type StoreFault = (typeof STORE_FAULTS)[number];

/** The variable a build compiles its store fault into. */
export const STORE_FAULT_VARIABLE = "PI_SESSION_STORE_FAULT";

/** Whether `value` names a store fault. */
export function isStoreFault(value: string): value is StoreFault {
	return (STORE_FAULTS as readonly string[]).includes(value);
}

/**
 * The store fault this build or process carries, `undefined` for none. Throws
 * on a value that names no fault, so a misspelt flag is never a clean build.
 */
export function storeFault(): StoreFault | undefined {
	const value = process.env.PI_SESSION_STORE_FAULT;
	if (!value) return undefined;
	if (!isStoreFault(value)) {
		throw new Error(`${STORE_FAULT_VARIABLE} is ${JSON.stringify(value)}, not one of ${STORE_FAULTS.join(", ")}`);
	}
	return value;
}
