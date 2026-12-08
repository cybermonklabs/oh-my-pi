import { expect, it, spyOn } from "bun:test";
import { Process } from "@oh-my-pi/pi-natives";
import { gracefulKillTreeOnce } from "../../src/tools/browser/attach";

it("only accepts an incomplete browser tree walk after the root has stopped", async () => {
	const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 60_000)"], {
		stdio: ["ignore", "ignore", "ignore"],
	});
	const partial = new Error(
		"cannot read process: signalled 1 processes of the tree, but one the walk could not read may not have been",
	);
	const refused = new Error("process tree termination was refused");
	let failure = refused;
	const terminate = spyOn(Process.prototype, "terminate").mockImplementation(() => Promise.reject(failure));
	try {
		await expect(gracefulKillTreeOnce(child.pid, 0)).rejects.toBe(refused);
		failure = partial;
		await expect(gracefulKillTreeOnce(child.pid, 0)).rejects.toBe(partial);
		// Keep the real pinned handle after the reap, as a native termination does.
		const pinned = Process.fromPid(child.pid);
		if (!pinned) throw new Error("the live browser fixture could not be pinned");
		child.kill("SIGKILL");
		await child.exited;
		const fromPid = spyOn(Process, "fromPid").mockReturnValue(pinned);
		try {
			await gracefulKillTreeOnce(child.pid, 0);
			failure = refused;
			await expect(gracefulKillTreeOnce(child.pid, 0)).rejects.toBe(refused);
		} finally {
			fromPid.mockRestore();
		}
	} finally {
		terminate.mockRestore();
		child.kill("SIGKILL");
		await child.exited;
	}
});
