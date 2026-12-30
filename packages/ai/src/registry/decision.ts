/**
 * A decision is one synchronous answer built from many checks of the same sources, such as one credentials check per
 * model pool. Inside {@link inOneDecision}, {@link readOncePerDecision} runs each distinct read once and gives every
 * later caller in the same decision that answer. The answers are dropped when the decision returns, so the next
 * decision reads every source afresh: nothing is timed, and no answer outlives the decision that read it.
 *
 * Never run a retry choice (whether or where a provider request is sent again) as a decision: each of its checks reads
 * the sources afresh, so a change between two checks is seen by the second.
 */

/** The reads of the decision running now, by owner and key; `undefined` between decisions. */
let decisionReads: Map<object, Map<string, unknown>> | undefined;

/** Kept for a key whose read has started and not yet returned. */
const READING = Symbol("reading");

/**
 * Run `decide` as one decision. `decide` must be synchronous: the decision ends when it returns, so a read after an
 * `await` inside it is a fresh read. A call made while a decision runs joins that decision.
 */
export function inOneDecision<T>(decide: () => T): T {
	if (decisionReads) return decide();
	decisionReads = new Map();
	try {
		return decide();
	} finally {
		decisionReads = undefined;
	}
}

/**
 * The answer of `read` for `owner` and `key`, read once per decision: inside {@link inOneDecision} the first call
 * reads and later calls get that answer; outside a decision every call reads. A read that throws keeps nothing.
 *
 * `read` must not ask for its own owner and key: before it returns there is no answer to give, and a second read
 * would break read-once. Inside a decision that call throws an Error that names the key.
 */
export function readOncePerDecision<T>(owner: object, key: string, read: () => T): T {
	if (!decisionReads) return read();
	let reads = decisionReads.get(owner);
	if (!reads) {
		reads = new Map();
		decisionReads.set(owner, reads);
	}
	if (reads.has(key)) {
		const kept = reads.get(key);
		if (kept === READING) {
			throw new Error(`readOncePerDecision: the read of key "${key}" asked for its own answer before it returned`);
		}
		return kept as T;
	}
	reads.set(key, READING);
	try {
		const value = read();
		reads.set(key, value);
		return value;
	} catch (error) {
		reads.delete(key);
		throw error;
	}
}
