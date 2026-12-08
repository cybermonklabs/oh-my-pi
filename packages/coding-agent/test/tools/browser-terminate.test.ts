import { expect, it, spyOn } from "bun:test";
import { Process } from "@oh-my-pi/pi-natives";
import { gracefulKillTreeOnce } from "../../src/tools/browser/attach";

const PARTLY_SIGNALLED = "but one the walk could not read may not have been";

it.each([
	["a refusal while the root runs", false, false],
	["an incomplete walk while the root runs", true, false],
	["an incomplete walk after the root exits", true, true],
	["another failure after the root exits", false, true],
] as const)(
	"reports browser cleanup correctly for %s",
	async (_name, partial, exit) => {
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				'Bun.serve({ port: 0, fetch() { return new Response("ok"); } }); console.log("ready");',
			],
			{
				stdin: "ignore",
				stdout: "pipe",
				stderr: "ignore",
			},
		);
		const reader = child.stdout.getReader();
		await reader.read();
		reader.releaseLock();
		const failure = new Error(partial ? `some processes were signalled, ${PARTLY_SIGNALLED}` : "termination refused");
		const terminate = spyOn(Process.prototype, "terminate").mockImplementation(async () => {
			if (exit) {
				child.kill("SIGKILL");
				await child.exited;
			}
			throw failure;
		});
		try {
			const stopped = gracefulKillTreeOnce(child.pid, 0);
			if (partial && exit) await stopped;
			else await expect(stopped).rejects.toBe(failure);
			expect(terminate).toHaveBeenCalledTimes(1);
		} finally {
			terminate.mockRestore();
			child.kill("SIGKILL");
			await child.exited;
		}
	},
	30_000,
);
