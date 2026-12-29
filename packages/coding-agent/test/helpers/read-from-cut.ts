import { afterAll, beforeAll } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

/**
 * Let the opens of the calling test file read a session from its newest compaction's cut on
 * (`SessionManager.readFromCut`), as every open did before INFRA-9191: for the tests of that logic, until it is
 * deleted. Call it at the top of the file, before any hook that opens a session; the default comes back after the file.
 */
export function readFromCutInThisFile(): void {
	beforeAll(() => {
		SessionManager.readFromCut = true;
		// Workers, and processes started with the current `process.env`, read the switch from their environment. A child
		// started with Bun.spawn()'s default environment (captured before this hook ran) does not: pass it explicitly.
		process.env.PI_SESSION_READ_FROM_CUT = "1";
	});
	afterAll(() => {
		SessionManager.readFromCut = false;
		delete process.env.PI_SESSION_READ_FROM_CUT;
	});
}
