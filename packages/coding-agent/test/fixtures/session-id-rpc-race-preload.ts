/**
 * Preload for the RPC `new_session` race in `session-explicit-id-rpc-race.test.ts`: it pauses a process at the claim of
 * `OMP_RACE_SESSION_ID`, so that another process can act in between. With `OMP_RACE_ROLE=loser` (an RPC process) it
 * pauses just before `SessionManager#newSession` claims the id. With `OMP_RACE_ROLE=winner` (a CLI launch) it pauses
 * just after `SessionManager.create` claimed the id, before anything is written. On pausing it writes the file
 * `<OMP_RACE_SIGNALS>/<role>-paused` (not stdout, which carries the RPC protocol); it goes on when the file
 * `<OMP_RACE_SIGNALS>/<role>-go` exists.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { NewSessionOptions } from "../../src/session/session-entries";
import { SessionManager } from "../../src/session/session-manager";

const { OMP_RACE_ROLE: role, OMP_RACE_SESSION_ID: sessionId, OMP_RACE_SIGNALS: signals } = process.env;
if (!role || !sessionId || !signals) {
	throw new Error("session-id-rpc-race-preload: set OMP_RACE_ROLE, OMP_RACE_SESSION_ID and OMP_RACE_SIGNALS");
}

const pause = (): void => {
	fs.writeFileSync(path.join(signals, `${role}-paused`), "");
	// The claim is synchronous, so the process waits here synchronously; the go file comes from another process.
	const go = path.join(signals, `${role}-go`);
	const deadline = Date.now() + 60_000;
	while (!fs.existsSync(go)) {
		if (Date.now() > deadline) throw new Error(`session-id-rpc-race-preload: ${go} did not appear within 60 s`);
		Bun.sleepSync(10);
	}
};

if (role === "loser") {
	const newSession = SessionManager.prototype.newSession;
	SessionManager.prototype.newSession = function (
		this: SessionManager,
		options?: NewSessionOptions,
	): Promise<string | undefined> {
		if (options?.sessionId === sessionId) pause();
		return newSession.call(this, options);
	};
} else {
	const create = SessionManager.create.bind(SessionManager);
	SessionManager.create = (...args: Parameters<typeof create>): SessionManager => {
		const manager = create(...args);
		if (args[3]?.sessionId === sessionId) pause();
		return manager;
	};
}
