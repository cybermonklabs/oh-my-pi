// Integration test: real timers are required (ts-no-test-timers exception). The broker is a separate process that
// its client starts, its children are real processes that ignore SIGTERM, and the bound under test is how long the
// broker outlives its last client: the row waits on the broker's own exit (`Process.waitForExit`, bounded).
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { Process } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createDaemonBrokerClient } from "../../src/launch/client";
import { daemonRuntimeDir } from "../../src/launch/paths";
import { readLiveDaemonBrokerPid } from "../../src/launch/presence";
import { BROKER_EXIT_BOUND_MS } from "../helpers/daemon-brokers";

describe("a project broker whose last client is gone", () => {
	for (const count of [1, 5]) {
		it(`leaves within the bound with ${count} supervised children that ignore SIGTERM`, async () => {
			using tempDir = TempDir.createSync("@omp-broker-stop-children-");
			await fs.mkdir(tempDir.join("project"));
			const projectDir = await fs.realpath(tempDir.join("project"));
			const client = await createDaemonBrokerClient(projectDir);
			const children: Process[] = [];
			let broker: Process | null = null;
			try {
				expect((await client.request({ op: "ping" })).op).toBe("ping");
				const pid = await readLiveDaemonBrokerPid(daemonRuntimeDir(projectDir));
				broker = pid === undefined ? null : Process.fromPid(pid);
				if (!broker) throw new Error("UNKNOWN: no live project broker");
				for (let i = 0; i < count; i++) {
					const name = `ignores-term-${i}`;
					const started = await client.request({
						op: "start",
						spec: {
							name,
							application: "/bin/sh",
							args: ["-c", "trap '' TERM; printf 'READY\\n'; exec sleep 60"],
							env: {},
							cwd: projectDir,
							pty: false,
							restart: "no",
							persist: false,
							detached: false,
						},
					});
					const child =
						started.op === "start" && started.daemon.pid !== undefined
							? Process.fromPid(started.daemon.pid)
							: null;
					if (!child) throw new Error(`UNKNOWN: ${name} did not start`);
					children.push(child);
					// Ready once the trap is set: a child stopped before that would end on SIGTERM.
					const ready = await client.request({
						op: "wait",
						name,
						for: "ready",
						pattern: "READY",
						timeoutMs: 5_000,
					});
					if (ready.op !== "wait" || ready.timedOut) throw new Error(`UNKNOWN: ${name} did not get ready`);
				}
				client.close();
				expect(await broker.waitForExit({ timeoutMs: BROKER_EXIT_BOUND_MS })).toBe(true);
				// The children went with the broker.
				for (const child of children) expect(await child.waitForExit({ timeoutMs: 1_000 })).toBe(true);
			} finally {
				client.close();
				for (const helper of [...children, broker]) {
					await helper?.terminate({ group: true, gracefulMs: 0, timeoutMs: 2_000 }).catch(() => false);
				}
			}
		}, 45_000);
	}
});
