// Integration test. Real timers are required (ts-no-test-timers exception): the property is that a broker stays up
// through a stretch of real time, its idle grace, before its first client arrives, and the broker's idle timer and
// its socket are real. The late client below waits 20 graces of real time; a broker that shut down within its grace
// has settled run() long before that, so the race below cannot pass by chance on a slow machine.
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { IpcConnection } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { startDaemonBrokerFromEnvironment } from "../../src/launch/broker";
import { createDaemonBrokerClient } from "../../src/launch/client";
import { daemonBrokerEndpoint } from "../../src/launch/paths";
import { DAEMON_IDLE_GRACE_ENV, DAEMON_PROJECT_DIR_ENV, DAEMON_RUNTIME_DIR_ENV } from "../../src/launch/protocol";

/** The broker's idle grace here, as a test's OMP_DAEMON_IDLE_GRACE_MS sets it (browser-relay-daemon.test.ts: 200). */
const GRACE_MS = 50;
/** How late the first client comes: well past the grace, well inside the time a spawner goes on dialling. */
const LATE_MS = 20 * GRACE_MS;

function restoreEnv(name: string, value: string | undefined): void {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

/** A broker in this process with idle grace {@link GRACE_MS}; `listening` settles once it accepts connections. */
function startBroker(projectDir: string, runtimeDir: string): { listening: Promise<void>; finished: Promise<void> } {
	const saved = [DAEMON_PROJECT_DIR_ENV, DAEMON_RUNTIME_DIR_ENV, DAEMON_IDLE_GRACE_ENV].map(
		name => [name, process.env[name]] as const,
	);
	process.env[DAEMON_PROJECT_DIR_ENV] = projectDir;
	process.env[DAEMON_RUNTIME_DIR_ENV] = runtimeDir;
	process.env[DAEMON_IDLE_GRACE_ENV] = String(GRACE_MS);
	const listening = Promise.withResolvers<void>();
	const finished = startDaemonBrokerFromEnvironment({ onListening: () => listening.resolve() });
	for (const [name, value] of saved) restoreEnv(name, value);
	return { listening: listening.promise, finished };
}

/** "shut down" when the broker's run() settles within `ms`, else "serving". */
function shutDownWithin(finished: Promise<void>, ms: number): Promise<"shut down" | "serving"> {
	return Promise.race([finished.then(() => "shut down" as const), Bun.sleep(ms).then(() => "serving" as const)]);
}

describe("a fresh daemon broker's idle shutdown", () => {
	// The release line's browser-relay-daemon row: the client that spawned the global broker found no endpoint for
	// 10 s ("Failed to start daemon broker ... No such file or directory"), the broker having shut down idle first.
	it("waits for the client that spawned it when that client dials after the idle grace", async () => {
		using tempDir = TempDir.createSync("@omp-launch-startup-grace-");
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "runtime");
		await fs.mkdir(projectDir);
		const previousTitle = process.title;
		// The client writes broker.token, which the broker reads at startup.
		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: GRACE_MS });
		const broker = startBroker(projectDir, runtimeDir);
		try {
			await broker.listening;
			expect(await shutDownWithin(broker.finished, LATE_MS)).toBe("serving");
			expect(await client.request({ op: "ping" })).toMatchObject({ op: "ping" });
			await client.request({ op: "shutdown" });
			await broker.finished;
		} finally {
			client.close();
			process.title = previousTitle;
		}
	}, 30_000);

	// Interim candidate 3's browser-relay-daemon row: the spawner had connected, and the idle shutdown closed its
	// connection before its first request was read ("Daemon broker connection closed").
	it("keeps a connection whose first request comes after the idle grace, and answers it", async () => {
		using tempDir = TempDir.createSync("@omp-launch-startup-grace-");
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "runtime");
		await fs.mkdir(projectDir);
		const previousTitle = process.title;
		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: GRACE_MS });
		const token = (await fs.readFile(path.join(runtimeDir, "broker.token"), "utf8")).trim();
		const broker = startBroker(projectDir, runtimeDir);
		let socket: IpcConnection | undefined;
		try {
			await broker.listening;
			socket = await IpcConnection.connect(daemonBrokerEndpoint(runtimeDir), { framing: "lines", timeoutMs: 1_000 });
			const answer = Promise.withResolvers<string>();
			const closed = Promise.withResolvers<"closed">();
			socket.start(
				line => answer.resolve(line),
				() => closed.resolve("closed"),
			);
			expect(await shutDownWithin(broker.finished, LATE_MS)).toBe("serving");
			socket.send(JSON.stringify({ id: "late-first-request", token, operation: { op: "ping" } }));
			const reply = await Promise.race([answer.promise, closed.promise]);
			expect(reply === "closed" ? reply : JSON.parse(reply)).toMatchObject({ id: "late-first-request", ok: true });
			await client.request({ op: "shutdown" });
			await broker.finished;
		} finally {
			socket?.destroy();
			client.close();
			process.title = previousTitle;
		}
	}, 30_000);
});
