import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import { Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import { AbortError, type ChildProcess, spawn } from "@oh-my-pi/pi-utils/ptree";

afterEach(() => {
	vi.restoreAllMocks();
});

const notAProcess = () => new Error("Value is not an instance of class `Process`");
const throwingLookup = (): Process => {
	throw notAProcess();
};

/** Spawns `script` and waits for its "ready" line (handlers installed, or the subreaper launched the command). */
async function spawnReady(script: string, subreaper = false): Promise<ChildProcess> {
	const child = spawn([process.execPath, "-e", script], { subreaper });
	const reader = child.stdout.getReader();
	await reader.read();
	reader.releaseLock();
	return child;
}

// A kill that never signals the child leaves `exited` pending until the test times out.
describe("ptree kill without a usable native process handle", () => {
	it.skipIf(process.platform === "win32").each([
		["the handle lookup throws", throwingLookup],
		[
			"native termination rejects",
			() => ({ terminate: () => Promise.reject(new Error("terminate failed")) }) as unknown as Process,
		],
	])("still ends a SIGTERM-ignoring child when %s", async (_name, fromPid) => {
		// Ignores SIGTERM, so only an escalation to SIGKILL ends it.
		const child = await spawnReady(
			'process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 1000);',
		);
		spyOn(Process, "fromPid").mockImplementation(fromPid);
		child.kill(undefined, 50);
		await child.exited;
		expect(child.proc.signalCode).toBe("SIGKILL");
	});
});

describe.skipIf(process.platform !== "linux")("ptree subreaper kill without a usable native process handle", () => {
	// Exits on its own, so a command the fallback cannot reach ends without a leak.
	const SHORT_CHILD = 'console.log("ready"); setTimeout(() => {}, 2000);';

	it.each([
		["the handle lookup throws", throwingLookup],
		[
			"the handle cannot list its children",
			() =>
				({
					children: () => {
						throw notAProcess();
					},
				}) as unknown as Process,
		],
	])("signals the subreaper directly when %s", async (_name, fromPid) => {
		for (const [stop, signalCode] of [
			[(child: ChildProcess) => child.kill(undefined, 50), "SIGTERM"],
			[(child: ChildProcess) => child.kill(undefined, -1), "SIGKILL"],
			[(child: ChildProcess) => child[Symbol.dispose](), "SIGTERM"],
		] as const) {
			const child = await spawnReady(SHORT_CHILD, true);
			const lookup = spyOn(Process, "fromPid").mockImplementation(fromPid);
			// The stop must neither throw nor report success without signalling.
			stop(child);
			await child.exited.catch(() => {});
			lookup.mockRestore();
			expect(child.proc.signalCode).toBe(signalCode);
		}
	});

	it("never leaves the subreaper or its command stopped when the stop fails while they are frozen", async () => {
		// The first children() read reports nothing, so the stop freezes the tree and
		// reads again; that read throws. The resume must still run, so the fallback's
		// SIGTERM ends the subreaper (a stopped one would only die at the SIGKILL)
		// and the command is not left stopped for ever. The fallback's group signal
		// can end the command itself on a hard kill, so the resume is also checked
		// directly: it is the SIGCONT the stop sends on its way out.
		for (const [gracefulMs, signalCode] of [
			[50, "SIGTERM"],
			[-1, "SIGKILL"],
		] as const) {
			const child = await spawnReady(SHORT_CHILD, true);
			const root = Process.fromPid(child.pid);
			const command = root?.children()[0];
			if (!root || !command) throw new Error("failed to capture the subreaper process tree");
			try {
				let reads = 0;
				const sent: number[] = [];
				const failingSecondRead = {
					children: (): Process[] => {
						if (++reads === 1) return [];
						throw notAProcess();
					},
					killTree: (signal?: number) => {
						if (signal !== undefined) sent.push(signal);
						return root.killTree(signal);
					},
				} as unknown as Process;
				const lookup = spyOn(Process, "fromPid").mockImplementation(pid =>
					pid === child.pid ? failingSecondRead : null,
				);
				child.kill(undefined, gracefulMs);
				await child.exited.catch(() => {});
				lookup.mockRestore();
				expect(reads).toBe(2);
				expect(sent, "the stop must resume the frozen tree").toContain(os.constants.signals.SIGCONT);
				expect(child.proc.signalCode).toBe(signalCode);
				// procfs reports size 0, so read it with readFile rather than a sized Bun.file read.
				// The fallback signals the group the subreaper leads, which can end the command
				// itself; a command that is gone is not left stopped.
				const state = await fs.readFile(`/proc/${command.pid}/stat`, "utf8").then(
					stat => stat.split(") ")[1]?.[0],
					(error: NodeJS.ErrnoException) => {
						// Only a process that no longer exists is gone; any other read error is a failure.
						if (error.code === "ENOENT" || error.code === "ESRCH") return "gone";
						throw error;
					},
				);
				expect(state, `command ${command.pid} left stopped`).not.toBe("T");
			} finally {
				command.killTree(9);
			}
		}
	});
});

it.skipIf(process.platform === "win32")(
	"escalates an owned group after its TERM-handling leader exits",
	async () => {
		const descendant = [
			'process.on("SIGTERM", () => {});',
			"console.log(process.pid);",
			'Bun.serve({ port: 0, fetch() { return new Response("ok"); } });',
		].join("\n");
		const leader = [
			'process.on("SIGTERM", () => process.exit(0));',
			`Bun.spawn([process.execPath, "-e", ${JSON.stringify(descendant)}], { stdout: "inherit", stderr: "inherit" });`,
			'Bun.serve({ port: 0, fetch() { return new Response("ok"); } });',
		].join("\n");
		const child = spawn([process.execPath, "-e", leader], { detached: true });
		let descendantPid: number | undefined;
		try {
			const reader = child.stdout.getReader();
			try {
				const ready = await reader.read();
				descendantPid = Number(new TextDecoder().decode(ready.value).trim());
			} finally {
				reader.releaseLock();
			}
			if (!descendantPid) throw new Error("the descendant did not report its pid");
			const descendantProcess = Process.fromPid(descendantPid);
			if (!descendantProcess) throw new Error("the descendant could not be pinned");
			spyOn(Process, "fromPid").mockImplementation(throwingLookup);
			child.kill(new AbortError(new Error("stop"), ""), 50);
			const result = await child.wait({ allowAbort: true });
			expect(result.exitError).toBeInstanceOf(AbortError);
			expect(child.proc.exitCode).toBe(0);
			await descendantProcess.waitForExit();
			expect(descendantProcess.status()).toBe(ProcessStatus.Exited);
		} finally {
			vi.restoreAllMocks();
			if (descendantPid) Process.fromPid(descendantPid)?.killTree(9);
			child.proc.kill("SIGKILL");
			await child.proc.exited;
		}
	},
	30_000,
);

it.skipIf(process.platform !== "win32")(
	"reports an unusable retained root handle when descendants still hold its pipes",
	async () => {
		const controller = new AbortController();
		const child = spawn([process.execPath, `${import.meta.dir}/fixtures/ptree-dead-root-probe.ts`], {
			signal: controller.signal,
		});
		let descendantPid: number | undefined;
		try {
			const reader = child.stdout.getReader();
			try {
				const ready = await reader.read();
				descendantPid = Number(new TextDecoder().decode(ready.value).trim());
			} finally {
				reader.releaseLock();
			}
			if (!descendantPid) throw new Error("the descendant did not report its pid");
			await child.proc.exited;
			const failure = notAProcess();
			const realStatus = Process.prototype.status;
			spyOn(Process.prototype, "killTree").mockImplementation(() => {
				throw failure;
			});
			spyOn(Process.prototype, "status").mockImplementation(function (this: Process) {
				if (this.pid === child.pid) throw failure;
				return realStatus.call(this);
			});
			controller.abort("stop the pipe-holding descendant");
			await expect(child.wait({ allowAbort: true })).rejects.toBe(failure);
		} finally {
			vi.restoreAllMocks();
			if (descendantPid) Process.fromPid(descendantPid)?.killTree(9);
			child.proc.kill("SIGKILL");
			await child.proc.exited;
		}
	},
	30_000,
);

it.skipIf(process.platform === "win32")(
	"escalates an owned group after its leader exits during the direct-signal fallback",
	async () => {
		const child = spawn(["sh", "-c", `trap 'exit 0' TERM; sh -c 'trap "" TERM; echo $$; exec sleep 600' & wait`], {
			detached: true,
		});
		const reader = child.stdout.getReader();
		const first = await reader.read();
		reader.releaseLock();
		const pid = Number(new TextDecoder().decode(first.value).trim());
		const descendant = Process.fromPid(pid);
		if (!descendant) throw new Error("the same-group descendant is missing");
		const realFromPid = Process.fromPid.bind(Process);
		const lookup = spyOn(Process, "fromPid").mockImplementation(pid => {
			if (pid === child.pid) throw notAProcess();
			return realFromPid(pid);
		});
		const waiting = child.wait({ allowAbort: true });
		void waiting.catch(() => undefined);
		try {
			child.kill(new AbortError("cancelled", ""), 50);
			await child.proc.exited;
			expect(child.proc.exitCode).toBe(0); // The leader's TERM trap ran before escalation.
			expect(await descendant.waitForExit({ timeoutMs: 5_000 })).toBe(true);
			expect((await waiting).exitError).toBeInstanceOf(AbortError);
		} finally {
			lookup.mockRestore();
			descendant.killTree(9);
			child.proc.kill("SIGKILL");
			await waiting.catch(() => undefined);
		}
	},
	30_000,
);

it.skipIf(process.platform !== "win32")(
	"reports unusable retained-handle cleanup when a dead Windows root leaves pipe readers open",
	async () => {
		const script = `
			const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 60_000)"], {
				stdin: "ignore", stdout: "inherit", stderr: "inherit", detached: true, windowsHide: true,
			});
			console.log(child.pid);
			await Bun.stdin.stream().getReader().read();
			process.exit(0);
		`;
		const child = spawn([process.execPath, "-e", script], { stdin: "pipe" });
		const reader = child.stdout.getReader();
		const first = await reader.read();
		reader.releaseLock();
		const pid = Number(new TextDecoder().decode(first.value).trim());
		const descendant = Process.fromPid(pid);
		const failure = notAProcess();
		child.stdin.write("exit\n");
		await child.stdin.end();
		await child.proc.exited;
		const attempted = Promise.withResolvers<void>();
		const kill = spyOn(Process.prototype, "killTree").mockImplementation(() => {
			attempted.resolve();
			throw failure;
		});
		const status = spyOn(Process.prototype, "status").mockImplementation(() => {
			throw failure;
		});
		const waiting = child.wait();
		void waiting.catch(() => undefined);
		try {
			child.kill(undefined, -1);
			await attempted.promise;
			kill.mockRestore();
			status.mockRestore();
			descendant?.killTree(9);
			await expect(waiting).rejects.toBe(failure);
		} finally {
			kill.mockRestore();
			status.mockRestore();
			descendant?.killTree(9);
			await waiting.catch(() => undefined);
		}
	},
	30_000,
);
