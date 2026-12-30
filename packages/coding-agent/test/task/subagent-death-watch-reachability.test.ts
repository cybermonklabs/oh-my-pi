/**
 * Guard on the branch that keeps a watch off a forwarding thread. A thread that forwards its
 * records has no log file of its own, so a watch opened there would read nothing and name every
 * run lost there twice.
 *
 * WHAT THESE ROWS PROVE, EXACTLY: that `activeLogPath()` really is `undefined` behind a
 * forwarder, and that `runFollowUpTurnOnHome` takes a different branch on a worker than on main
 * — each identified by the error it comes back with. They do NOT prove no watch is opened: code
 * that opened and closed one before the same throw would leave both green. The conclusion that
 * none is opened rests on the production ordering (the worker branch returns to main above the
 * watch, and no pool exists off main to reach the other call site), which these rows do not
 * read. What they do catch is that ordering changing: the errors move when it does.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { runFollowUpTurnOnHome } from "@oh-my-pi/pi-coding-agent/thread/executor-routing";
import { isMainThread, setCurrentThreadId } from "@oh-my-pi/pi-coding-agent/thread/identity";
import { logger } from "@oh-my-pi/pi-utils";

afterEach(() => {
	logger.setLogForwarder(undefined);
	setCurrentThreadId("main");
	vi.restoreAllMocks();
});

it("a forwarding thread has no active log path", () => {
	// CONTROL: on this thread, with no forwarder, the transport answers with a name.
	logger.setTransports({ console: false, file: true });
	// The name is chosen when the first record selects a file, not when the transport is set.
	expect(logger.activeLogPath()).toBeUndefined();
	logger.error("probe record");
	logger.flush();
	expect(typeof logger.activeLogPath()).toBe("string");

	logger.setLogForwarder({ emit: () => {}, flush: () => {} });
	expect(logger.activeLogPath()).toBeUndefined();
});

it("a worker's follow-up turn leaves for main before any watch is opened", async () => {
	// CONTROL: on main the call gets past the worker branch and fails on its own check.
	expect(isMainThread()).toBe(true);
	await expect(runFollowUpTurnOnHome({} as never, { id: "Probe", agent: { name: "task" } } as never)).rejects.toThrow(
		/live session of unknown origin/,
	);

	// On a worker with no link installed, it fails in the branch that returns to main — the
	// branch that is above `watchSubagentRunDeath` in the function.
	setCurrentThreadId("w1");
	expect(isMainThread()).toBe(false);
	await expect(runFollowUpTurnOnHome({} as never, { id: "Probe", agent: { name: "task" } } as never)).rejects.toThrow(
		/worker link to main is not installed/,
	);
});
