// Integration test: real brokers in their own processes (ts-no-test-timers exception). Each row asks whether a
// request started a broker, and waits on that broker's own exit, never on a guessed sleep.
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { closeDaemonClients, createDaemonBrokerClient, DaemonBrokerUnavailableError } from "../../src/launch/client";
import { daemonBrokerEndpoint, daemonRuntimeDir, probeBrokerEndpoint } from "../../src/launch/paths";
import { readLiveDaemonBrokerPid } from "../../src/launch/presence";
import { BROKER_EXIT_BOUND_MS } from "../helpers/daemon-brokers";

const brokers: Process[] = [];

afterEach(async () => {
	await closeDaemonClients().catch(() => undefined);
	for (const broker of brokers.splice(0)) {
		if (await broker.waitForExit({ timeoutMs: BROKER_EXIT_BOUND_MS })) continue;
		await broker.terminate({ group: true, gracefulMs: 0, timeoutMs: 2_000 });
	}
});

async function project(tempDir: TempDir, name: string): Promise<string> {
	await fs.mkdir(tempDir.join(name));
	return fs.realpath(tempDir.join(name));
}

/** Whether any broker serves `dir` now: its endpoint answers, or `broker.pid` names a live process. */
async function brokerServes(dir: string): Promise<boolean> {
	const runtimeDir = daemonRuntimeDir(dir);
	if ((await probeBrokerEndpoint(daemonBrokerEndpoint(runtimeDir))) === "live") return true;
	return (await readLiveDaemonBrokerPid(runtimeDir)) !== undefined;
}

describe("a daemon request that may not start a broker", () => {
	it("fails where no broker serves the scope, and starts none", async () => {
		using tempDir = TempDir.createSync("@omp-no-start-");
		const dir = await project(tempDir, "repo");
		const client = await createDaemonBrokerClient(dir);
		try {
			await expect(client.request({ op: "ping" }, undefined, { startBroker: false })).rejects.toBeInstanceOf(
				DaemonBrokerUnavailableError,
			);
			expect(await brokerServes(dir)).toBe(false);
		} finally {
			client.close();
		}
	}, 30_000);

	it("control: the same request starts one when it may", async () => {
		using tempDir = TempDir.createSync("@omp-no-start-control-");
		const dir = await project(tempDir, "repo");
		const client = await createDaemonBrokerClient(dir);
		try {
			expect((await client.request({ op: "ping" })).op).toBe("ping");
			const pid = await readLiveDaemonBrokerPid(daemonRuntimeDir(dir));
			const broker = pid === undefined ? null : Process.fromPid(pid);
			if (!broker || broker.status() !== ProcessStatus.Running)
				throw new Error(`UNKNOWN: no live broker for ${dir}`);
			brokers.push(broker);
		} finally {
			client.close();
		}
	}, 30_000);

	it("uses the broker a request of the same client started", async () => {
		using tempDir = TempDir.createSync("@omp-no-start-shared-");
		const dir = await project(tempDir, "repo");
		const client = await createDaemonBrokerClient(dir);
		try {
			const started = await client.request({ op: "ping" });
			const kept = await client.request({ op: "ping" }, undefined, { startBroker: false });
			if (started.op !== "ping" || started.pid === undefined)
				throw new Error("UNKNOWN: the broker named no process");
			const broker = Process.fromPid(started.pid);
			if (!broker) throw new Error(`UNKNOWN: process ${started.pid} cannot be pinned`);
			brokers.push(broker);
			expect(kept).toMatchObject({ op: "ping", pid: started.pid, processStart: started.processStart });
		} finally {
			client.close();
		}
	}, 30_000);

	it("lets a request that may start one do so while it waits for the same connection", async () => {
		using tempDir = TempDir.createSync("@omp-no-start-race-");
		const dir = await project(tempDir, "repo");
		const client = await createDaemonBrokerClient(dir);
		try {
			// Both requests connect through one in-flight attempt: the refused one must not refuse the other.
			const refused = client.request({ op: "ping" }, undefined, { startBroker: false }).then(
				answer => answer.op,
				(error: unknown) => error,
			);
			const started = await client.request({ op: "ping" });
			if (started.op !== "ping" || started.pid === undefined)
				throw new Error("UNKNOWN: the broker named no process");
			const broker = Process.fromPid(started.pid);
			if (!broker) throw new Error(`UNKNOWN: process ${started.pid} cannot be pinned`);
			brokers.push(broker);
			const outcome = await refused;
			expect(outcome === "ping" || outcome instanceof DaemonBrokerUnavailableError).toBe(true);
		} finally {
			client.close();
		}
	}, 30_000);
});
