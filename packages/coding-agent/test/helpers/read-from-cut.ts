import { vi } from "bun:test";
import * as sessionLoader from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

/**
 * Let the opens of one test case read a session from its newest compaction's cut on (`SessionManager.readFromCut`), as
 * every open did before INFRA-9191, for a case that tests that logic until it is deleted. Every other case runs on the
 * production default: every open reads the whole session. Declare it first in the case, before anything that opens a
 * session, so the session closes before the switch goes back: `using _cut = readFromCutInThisCase();`. Workers, and
 * processes started with the current `process.env`, read the switch from their environment; a child started with
 * Bun.spawn()'s default environment (captured before the case ran) does not: pass it explicitly.
 */
export function readFromCutInThisCase(): Disposable {
	const flag = SessionManager.readFromCut;
	const env = process.env.PI_SESSION_READ_FROM_CUT;
	SessionManager.readFromCut = true;
	process.env.PI_SESSION_READ_FROM_CUT = "1";
	return {
		[Symbol.dispose]() {
			SessionManager.readFromCut = flag;
			if (env === undefined) delete process.env.PI_SESSION_READ_FROM_CUT;
			else process.env.PI_SESSION_READ_FROM_CUT = env;
		},
	};
}

/**
 * Count, for one test case, the suffix windows the opens in this process read back from the end of a session to find
 * its newest compaction's cut (visitSessionSuffix, which only the read from a cut calls). A whole open reads none. A
 * case whose subject is the read from a cut, also where that read declines and the session is read whole, asserts the
 * count is above zero, so it fails when the switch is off: `using suffix = countSuffixReads();` after its
 * `readFromCutInThisCase()`.
 */
export function countSuffixReads(): Disposable & { readonly count: number } {
	const visit = vi.spyOn(sessionLoader, "visitSessionSuffix");
	return {
		get count() {
			return visit.mock.calls.length;
		},
		[Symbol.dispose]() {
			visit.mockRestore();
		},
	};
}
