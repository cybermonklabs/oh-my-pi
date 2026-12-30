import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { executeBash } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import * as piNatives from "@oh-my-pi/pi-natives";
import type { Shell, ShellRunResult } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";

/** `one`, then `two` half a second later, then a long sleep for the cancel to stop. */
const CANCEL_LATER = "printf 'one\\n'; sleep 0.5; printf 'two\\n'; sleep 20";

describe("a caller's cancel on the real native shell", () => {
	let tempDir: TempDir;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@omp-bash-cancel-keeps-output-");
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
	});

	afterEach(() => {
		resetSettingsForTest();
		vi.restoreAllMocks();
		tempDir.removeSync();
	});

	/** Passes `Shell.run` through and keeps the native run's own result. */
	function keepNativeResult(): () => Promise<ShellRunResult | undefined> {
		const realRun = piNatives.Shell.prototype.run;
		let native: Promise<ShellRunResult> | undefined;
		vi.spyOn(piNatives.Shell.prototype, "run").mockImplementation(function (this: Shell, options, onChunk) {
			native = realRun.call(this, options, onChunk);
			return native;
		});
		return async () => (native ? await native : undefined);
	}

	/**
	 * Cancels `CANCEL_LATER` from inside the first output callback, 1.5 s in (after `two` was written), then blocks
	 * the JavaScript thread `blockAfterMs` more: past the native shell's 2 s bound on its post-cancel drain, the
	 * native run stops its bridge with `two` still in it and reports the drop.
	 */
	async function cancelInFirstCallback(blockAfterMs: number) {
		const nativeResult = keepNativeResult();
		const controller = new AbortController();
		let blocked = false;
		const result = await executeBash(CANCEL_LATER, {
			cwd: tempDir.path(),
			timeout: 0,
			chunkThrottleMs: 0,
			signal: controller.signal,
			onChunk: () => {
				if (blocked) return;
				blocked = true;
				Bun.sleepSync(1_500);
				controller.abort();
				if (blockAfterMs > 0) Bun.sleepSync(blockAfterMs);
			},
		});
		return { result, native: await nativeResult() };
	}

	// Failure mode: the cancel stopped taking output and never read the native result: the drop the run reported
	// was lost, and the output above `[Command cancelled]` read as whole.
	it("heads the output with the drop the native run reported after the cancel", async () => {
		const { result, native } = await cancelInFirstCallback(6_000);
		expect(native?.outputDropped).toBe(true);
		expect(result.cancelled).toBe(true);
		expect(result.output.split("\n")[0]).toBe("[Command cancelled; part of the output was dropped]");
		expect(result.output).toContain("one");
	}, 60_000);

	// Failure mode: the native run delivered `two` after the cancel, and the executor threw it away.
	it("keeps output the native run delivered after the cancel", async () => {
		const { result, native } = await cancelInFirstCallback(0);
		expect(native?.outputDropped).toBeUndefined();
		expect(result.cancelled).toBe(true);
		expect(result.output.split("\n")[0]).toBe("[Command cancelled]");
		expect(result.output).toContain("one");
		expect(result.output).toContain("two");
	}, 60_000);

	// The control: a cancel after `two` arrived keeps it, at any version of the executor.
	it("keeps output that arrived before the cancel", async () => {
		const controller = new AbortController();
		let seen = "";
		const result = await executeBash(CANCEL_LATER, {
			cwd: tempDir.path(),
			timeout: 0,
			chunkThrottleMs: 0,
			signal: controller.signal,
			onChunk: chunk => {
				seen += chunk;
				if (seen.includes("two")) controller.abort();
			},
		});
		expect(result.cancelled).toBe(true);
		expect(result.output).toContain("one");
		expect(result.output).toContain("two");
	}, 60_000);
});
