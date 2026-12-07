// Real unified daemon, IPC client and service child; only that child's native terminate is replaced.
import { describe, expect, it, mock, spyOn } from "bun:test";
import { Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import { probeDaemon } from "../../src/daemon/client";
import type { DaemonClient } from "../../src/daemon/protocol";
import { startDaemonFromEnvironment } from "../../src/daemon/server";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";

const NAME = "stop-refused";

/** A refusing native stop must reach the caller without retiring its still-running service. */
async function withRefusingDaemon(
	terminate: (real: Process["terminate"], options: Parameters<Process["terminate"]>[0]) => Promise<boolean>,
	body: (client: DaemonClient, daemonPid: number) => Promise<void>,
): Promise<void> {
	const isolated = await IsolatedDaemon.create();
	const previousTitle = process.title;
	const finished = startDaemonFromEnvironment();
	let client: DaemonClient | undefined;
	let daemonPid: number | undefined;
	try {
		client = await waitFor(probeDaemon, "in-process daemon to listen");
		const started = await client.open({
			kind: "proc",
			scope: { kind: "project", dir: isolated.dir },
			key: NAME,
			proc: {
				application: process.execPath,
				args: ["-e", "setInterval(() => {}, 1_000)"],
				env: {},
				cwd: isolated.dir,
				pty: false,
			},
			policy: { hold: "persist", restart: "no", survive: "exec" },
		});
		daemonPid = started.unit.pids[0];
		if (daemonPid === undefined) throw new Error("the daemon did not start");
		const pid = daemonPid;
		const fromPid = Process.fromPid.bind(Process);
		spyOn(Process, "fromPid").mockImplementation((candidate: number) => {
			const processRef = fromPid(candidate);
			if (processRef && candidate === pid) {
				const real = processRef.terminate.bind(processRef);
				spyOn(processRef, "terminate").mockImplementation(options => terminate(real, options));
			}
			return processRef;
		});
		await body(client, daemonPid);
	} finally {
		mock.restore();
		if (daemonPid !== undefined) await Process.fromPid(daemonPid)?.terminate({ group: true, timeoutMs: 2_000 });
		await client?.request({ op: "shutdown" }).catch(() => undefined);
		client?.close();
		await finished;
		process.title = previousTitle;
		await isolated.dispose();
	}
}

describe.skipIf(process.platform === "win32")("a daemon stop whose terminate rejects", () => {
	it("fails the stop when terminate refuses and the daemon still runs", async () => {
		const refusal = new Error("terminate refused");
		await withRefusingDaemon(
			() => Promise.reject(refusal),
			async (client, daemonPid) => {
				await expect(client.request({ op: "stop", unit: NAME, timeoutMs: 500 })).rejects.toThrow(
					"terminate refused",
				);
				// The refusal left the daemon running.
				expect(Process.fromPid(daemonPid)?.status()).toBe(ProcessStatus.Running);
			},
		);
	}, 20_000);

	it("goes on when the walk could not read the whole tree but the daemon stopped", async () => {
		await withRefusingDaemon(
			async (real, options) => {
				await real(options);
				throw new Error(
					"cannot list the threads of process 1: Too many open files: signalled 1 processes of the tree, " +
						"but one the walk could not read may not have been",
				);
			},
			async client => {
				const stopped = await client.request({ op: "stop", unit: NAME, timeoutMs: 500 });
				expect(stopped.unit.state).not.toBe("running");
				expect(stopped.unit.state).not.toBe("stopping");
			},
		);
	}, 20_000);

	it("fails the stop when the walk could not read the whole tree and the daemon still runs", async () => {
		await withRefusingDaemon(
			() =>
				Promise.reject(
					new Error(
						"cannot list the threads of process 1: Too many open files: signalled 0 processes of the tree, " +
							"but one the walk could not read may not have been",
					),
				),
			async (client, daemonPid) => {
				await expect(client.request({ op: "stop", unit: NAME, timeoutMs: 500 })).rejects.toThrow(
					"the walk could not read",
				);
				expect(Process.fromPid(daemonPid)?.status()).toBe(ProcessStatus.Running);
			},
		);
	}, 20_000);
});
