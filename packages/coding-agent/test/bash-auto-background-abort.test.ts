import { expect, spyOn, test } from "bun:test";
import * as path from "node:path";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { Shell } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";

/**
 * A job manager is what sends a command down the managed (promotable) path; without one the tool runs
 * the command directly. Both paths carry the abort, so the row runs with and without a manager.
 */
function makeTool(cwd: string, manager: AsyncJobManager | undefined) {
	return new BashTool({
		cwd,
		hasUI: false,
		skills: [],
		getSessionFile: () => null,
		getSessionId: () => cwd,
		getAgentId: () => null,
		getClientBridge: () => undefined,
		asyncJobManager: manager,
		settings: Settings.isolated(),
	} as unknown as ToolSession);
}

test.skipIf(process.platform !== "linux").each([false, true])(
	"Bash tool waits for the TERM trap while aborting with a job manager=%s",
	async managed => {
		using tmp = TempDir.createSync("@pi-read-r7-autobg-stop-");
		const cwd = tmp.path();
		const manager = managed ? new AsyncJobManager({ retentionMs: 0 }) : undefined;
		const originalRun = Shell.prototype.run;
		const nativeEnd = Promise.withResolvers<void>();
		const nativeSpy = spyOn(Shell.prototype, "run").mockImplementation(function (this: Shell, options, onChunk) {
			const run = originalRun.call(this, options, onChunk);
			void run.then(
				() => nativeEnd.resolve(),
				() => nativeEnd.resolve(),
			);
			return run;
		});
		const ready = Bun.file(path.join(cwd, "tool-ready"));
		const done = Bun.file(path.join(cwd, "tool-stopped"));
		try {
			const controller = new AbortController();
			const tool = makeTool(cwd, manager);
			const result = tool
				.execute(
					"r7-auto-background-stop",
					{
						command: "trap 'sleep 0.5; : > tool-stopped; exit 3' TERM; : > tool-ready; read x < /dev/zero",
					},
					controller.signal,
				)
				.then(
					value => ({ result: value, denied: false }),
					error => ({ result: error, denied: true }),
				);
			const deadline = performance.now() + 10_000;
			// Observe the shell setup marker before testing the turn's abort signal.
			while (!(await ready.exists())) {
				if (performance.now() >= deadline) throw new Error("Bash tool never reached its read");
				await Bun.sleep(20);
			}
			const start = performance.now();
			controller.abort();
			const outcome = await result;
			const elapsed = performance.now() - start;
			const doneAtToolResult = await done.exists();
			await nativeEnd.promise;
			const doneAtNativeEnd = await done.exists();
			console.error(
				`job manager=${managed}: tool responded after ${elapsed.toFixed(0)} ms, TERM marker at tool result=${doneAtToolResult}, at native end=${doneAtNativeEnd}, threw=${outcome.denied}`,
			);
			expect(doneAtNativeEnd).toBe(true);
			expect(doneAtToolResult).toBe(true);
		} finally {
			nativeSpy.mockRestore();
			await manager?.dispose();
		}
	},
);
