import { afterEach, expect, it, vi } from "bun:test";
import * as timers from "node:timers/promises";
import { DapSessionManager } from "@oh-my-pi/pi-coding-agent/dap/session";
import { logger } from "@oh-my-pi/pi-utils";
import { inSession, watchRecordContexts } from "../helpers/session-context-probe";

afterEach(() => {
	vi.restoreAllMocks();
});

it("runs the idle-session sweep of a DAP manager made in a session in no session's context", async () => {
	using watch = watchRecordContexts("DAP cleanup sweep");
	// One sweep tick, at once; the loop reads it in the context the sweep runs in and writes a record there.
	const swept = Promise.withResolvers<void>();
	vi.spyOn(timers, "setInterval").mockImplementation(async function* () {
		logger.warn("DAP cleanup sweep");
		swept.resolve();
		yield null;
	} as unknown as typeof timers.setInterval);

	inSession("first", () => new DapSessionManager());
	await swept.promise;
	// Control: the probe sees the session when the record is written in it.
	inSession("second", () => logger.warn("DAP cleanup sweep control"));

	expect(watch.seen).toEqual([{}, { log: "second", span: "second", owner: "second" }]);
});
