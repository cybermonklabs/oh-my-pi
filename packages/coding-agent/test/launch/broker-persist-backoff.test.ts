// Integration tests of the real daemon broker with a record whose directory refuses writes (chmod
// 555, as a disk that stays full). In the first two, the record is a detached daemon of an older
// broker that recorded no start mark: recovery keeps it, `stop` leaves it `stopping` (nothing to
// pin), and the broker's monitor of recovered detached daemons keeps polling it. In the last two,
// the record is the broker's own daemon, which exits while the write of its exit fails. The broker's
// writes into the record's directory and its persistence warnings are counted with spies, so each
// test's client connects only once its in-process broker listens, every wait on a spy fails at once
// when another broker holds the scope, and no broker may hold it after the test's broker ended.
import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Process } from "@oh-my-pi/pi-natives";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import {
	createDaemonBrokerClient,
	type DaemonBrokerClient,
	DaemonOperationPendingError,
} from "../../src/launch/client";
import { expectNoBrokerLeft, expectOwnBroker, startBroker } from "./helpers";

const NAME = "persist-backoff";

async function stateOf(client: DaemonBrokerClient): Promise<string | undefined> {
	const listed = await client.request({ op: "list" });
	if (listed.op !== "list") throw new Error(`unexpected result: ${listed.op}`);
	return listed.daemons.find(daemon => daemon.name === NAME)?.state;
}

async function diskState(metaPath: string): Promise<string> {
	return JSON.parse(await fs.readFile(metaPath, "utf8")).daemon.state;
}

interface Daemon {
	pid: number;
	mark: string | null | undefined;
}

/** Starts a `sleep` daemon through `client`, and returns its pid and start mark. */
async function startSleep(client: DaemonBrokerClient, projectDir: string, detached: boolean): Promise<Daemon> {
	const started = await client.request({
		op: "start",
		spec: {
			name: NAME,
			application: "sleep",
			args: ["600"],
			env: {},
			cwd: projectDir,
			pty: false,
			restart: "no",
			persist: true,
			detached,
		},
	});
	if (started.op !== "start" || started.daemon.pid === undefined) throw new Error("no daemon started");
	return { pid: started.daemon.pid, mark: Process.fromPid(started.daemon.pid)?.startMark };
}

/** A detached daemon, recorded by a broker that then exits, as an older broker recorded it: no mark. */
async function recordUnpinnable(projectDir: string, runtimeDir: string, metaPath: string): Promise<Daemon> {
	const first = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: 5_000 });
	const firstBroker = await startBroker(first, projectDir, runtimeDir);
	let daemon: Daemon;
	try {
		daemon = await startSleep(first, projectDir, true);
	} finally {
		await first.request({ op: "shutdown" }).catch(() => undefined);
		first.close();
		await firstBroker.finished;
	}
	await expectNoBrokerLeft(runtimeDir);
	const meta = JSON.parse(await fs.readFile(metaPath, "utf8"));
	delete meta.daemon.processStart;
	await fs.writeFile(metaPath, JSON.stringify(meta));
	return daemon;
}

/** Kills only the daemon a test started, by the pid and mark recorded at its start. */
function killDaemon(daemon: Daemon | undefined, signal: NodeJS.Signals): boolean {
	if (daemon?.mark == null || Process.fromPid(daemon.pid)?.startMark !== daemon.mark) return false;
	process.kill(daemon.pid, signal);
	return true;
}

function paths(root: string) {
	const dir = path.join(root, "runtime", "daemons", NAME);
	return {
		projectDir: path.join(root, "project"),
		runtimeDir: path.join(root, "runtime"),
		dir,
		metaPath: path.join(dir, "meta.json"),
	};
}

/** Counts the broker's persistence warnings, and silences every warning. */
function countWarnings(): { warned: { failed: number; again: number }; restore(): void } {
	const warned = { failed: 0, again: 0 };
	const spy = spyOn(logger, "warn").mockImplementation(((message: string) => {
		if (message.startsWith("Failed to persist daemon metadata")) warned.failed++;
		if (message.startsWith("Persisted daemon metadata again")) warned.again++;
	}) as typeof logger.warn);
	return { warned, restore: () => spy.mockRestore() };
}

/**
 * Waits until `done`, with no bound of its own: the runner bounds the wait. The spies count only
 * this process's broker, so a wait fails at once, naming the holder, when another process holds
 * the scope, instead of waiting for a warning that cannot come.
 */
async function untilOwnBroker(runtimeDir: string, done: () => boolean | Promise<boolean>): Promise<void> {
	while (!(await done())) {
		await expectOwnBroker(runtimeDir);
		await Bun.sleep(20);
	}
}

/**
 * Waits until the broker has handled a write that failed, which it warns at the first failure
 * in a row. A reply does not wait for the write its request queued, so on a loaded host the
 * failure may land after it.
 */
async function failureHandled(warned: { failed: number }, runtimeDir: string): Promise<void> {
	await untilOwnBroker(runtimeDir, () => warned.failed > 0);
}

it("backs off a write that keeps failing, warns once, and writes once the disk takes writes", async () => {
	using tempDir = TempDir.createSync("@omp-launch-persist-backoff-");
	const { projectDir, runtimeDir, dir, metaPath } = paths(tempDir.path());
	await fs.mkdir(projectDir);
	const previousTitle = process.title;
	let daemon: Daemon | undefined;
	try {
		daemon = await recordUnpinnable(projectDir, runtimeDir, metaPath);
		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: 5_000 });
		const broker = await startBroker(client, projectDir, runtimeDir);
		const writes = { n: 0 };
		const realWrite = Bun.write;
		const writeSpy = spyOn(Bun, "write").mockImplementation(((destination: unknown, ...rest: unknown[]) => {
			if (typeof destination === "string" && destination.startsWith(dir)) writes.n++;
			return (realWrite as (...args: unknown[]) => unknown).call(Bun, destination, ...rest);
		}) as typeof Bun.write);
		const { warned, restore: restoreWarnings } = countWarnings();
		try {
			expect(await stateOf(client)).toBe("running");
			await fs.chmod(dir, 0o555);
			// The stop's write fails: warned once, whatever its wait loop tried since. Nothing can pin this record,
			// so nothing confirms its process gone and the stop keeps the name rather than answering; what this row
			// needs of it is the state change, which a request reads.
			const stopping = client.request({ op: "stop", name: NAME, timeoutMs: 300 }).then(
				result => `answered ${result.op}`,
				(error: unknown) =>
					error instanceof DaemonOperationPendingError
						? `pending ${error.phase}`
						: `failed ${error instanceof Error ? error.message : String(error)}`,
			);
			await untilOwnBroker(runtimeDir, async () => (await stateOf(client)) === "stopping");
			await failureHandled(warned, runtimeDir);
			expect(warned).toEqual({ failed: 1, again: 0 });

			// 3 s with no request, while the monitor polls every 100 ms: the retries back off
			// (their gaps double from 100 ms), so at most 5 fall in any 3 s, each one write
			// that fails; none is warned. A loaded host only makes fewer.
			const idleFrom = writes.n;
			await Bun.sleep(3_000);
			const idleWrites = writes.n - idleFrom;
			expect({ atMostFive: idleWrites <= 5, idleWrites, warned: { ...warned } }).toEqual({
				atMostFive: true,
				idleWrites,
				warned: { failed: 1, again: 0 },
			});

			// A request tries again at once, whatever the backoff.
			const requestFrom = writes.n;
			expect(await stateOf(client)).toBe("stopping");
			expect(writes.n - requestFrom).toBeGreaterThanOrEqual(1);
			expect(warned).toEqual({ failed: 1, again: 0 });

			// Once the directory takes writes again, a poll (no request) writes the record,
			// within one backoff, and the recovery is warned once.
			await fs.chmod(dir, 0o755);
			await untilOwnBroker(runtimeDir, async () => (await diskState(metaPath)) === "stopping");
			await untilOwnBroker(runtimeDir, () => warned.again > 0);
			expect(warned).toEqual({ failed: 1, again: 1 });
			// The stop itself never answered: its process is still there and unpinnable.
			// The stop gave the caller the phase it had reached, named as that, rather than any failure or silence:
			// its process is still there and unpinnable, so the name is still held.
			expect(["pending kill pending", "pending exit unconfirmed", "pending stopping"]).toContain(await stopping);
		} finally {
			writeSpy.mockRestore();
			restoreWarnings();
			await fs.chmod(dir, 0o755).catch(() => undefined);
			await client.request({ op: "shutdown" }).catch(() => undefined);
			client.close();
			await broker.finished;
		}
		await expectNoBrokerLeft(runtimeDir);
	} finally {
		process.title = previousTitle;
		killDaemon(daemon, "SIGKILL");
	}
}, 30_000);

it("times the backoff on the monotonic clock: a backward step of the wall clock does not hold a poll's retry", async () => {
	using tempDir = TempDir.createSync("@omp-launch-persist-clock-");
	const { projectDir, runtimeDir, dir, metaPath } = paths(tempDir.path());
	await fs.mkdir(projectDir);
	const previousTitle = process.title;
	let daemon: Daemon | undefined;
	try {
		daemon = await recordUnpinnable(projectDir, runtimeDir, metaPath);
		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: 5_000 });
		const broker = await startBroker(client, projectDir, runtimeDir);
		const realNow = Date.now.bind(Date);
		let clockSpy: { mockRestore(): void } | undefined;
		const { warned, restore: restoreWarnings } = countWarnings();
		try {
			expect(await stateOf(client)).toBe("running");
			await fs.chmod(dir, 0o555);
			// Unpinnable, so the stop keeps the name and answers nothing; this row needs the state change alone.
			const stopping = client.request({ op: "stop", name: NAME, timeoutMs: 300 }).then(
				result => `answered ${result.op}`,
				(error: unknown) =>
					error instanceof DaemonOperationPendingError
						? `pending ${error.phase}`
						: `failed ${error instanceof Error ? error.message : String(error)}`,
			);
			await untilOwnBroker(runtimeDir, async () => (await stateOf(client)) === "stopping");
			await failureHandled(warned, runtimeDir);
			expect({ memory: await stateOf(client), disk: await diskState(metaPath) }).toEqual({
				memory: "stopping",
				disk: "running",
			});
			// The wall clock steps back 60 s, as when NTP corrects a clock that ran fast, or a VM
			// is restored from a snapshot; then the directory takes writes again.
			clockSpy = spyOn(Date, "now").mockImplementation(() => realNow() - 60_000);
			await fs.chmod(dir, 0o755);
			// With no request, a poll writes the record within one backoff (at most 5 s). A
			// backoff timed on the wall clock waits for the step too, 60 s more. The wait is
			// timed on the monotonic clock, which the step does not move.
			const from = performance.now();
			while ((await diskState(metaPath)) !== "stopping" && performance.now() - from < 15_000) {
				await Bun.sleep(20);
			}
			expect(await diskState(metaPath)).toBe("stopping");
			// The stop gave the caller the phase it had reached, named as that, rather than any failure or silence:
			// its process is still there and unpinnable, so the name is still held.
			expect(["pending kill pending", "pending exit unconfirmed", "pending stopping"]).toContain(await stopping);
		} finally {
			clockSpy?.mockRestore();
			restoreWarnings();
			await fs.chmod(dir, 0o755).catch(() => undefined);
			await client.request({ op: "shutdown" }).catch(() => undefined);
			client.close();
			await broker.finished;
		}
		await expectNoBrokerLeft(runtimeDir);
	} finally {
		process.title = previousTitle;
		killDaemon(daemon, "SIGKILL");
	}
}, 45_000);

for (const detached of [false, true]) {
	it(`writes the exit of a ${detached ? "detached" : "pipe"} daemon again after its write failed`, async () => {
		using tempDir = TempDir.createSync("@omp-launch-persist-settled-");
		const { projectDir, runtimeDir, dir, metaPath } = paths(tempDir.path());
		await fs.mkdir(projectDir);
		const previousTitle = process.title;
		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: 5_000 });
		const broker = await startBroker(client, projectDir, runtimeDir);
		const { warned, restore: restoreWarnings } = countWarnings();
		let daemon: Daemon | undefined;
		try {
			daemon = await startSleep(client, projectDir, detached);
			await fs.chmod(dir, 0o555);
			// The broker's own child exits while the write of its exit fails.
			expect(killDaemon(daemon, "SIGTERM")).toBe(true);
			const waited = await client.request({ op: "wait", name: NAME, for: "exit", timeoutMs: 10_000 });
			if (waited.op !== "wait") throw new Error(`unexpected result: ${waited.op}`);
			const settled = waited.daemon.state;
			expect({ timedOut: waited.timedOut, settled: ["exited", "failed"].includes(settled) }).toEqual({
				timedOut: false,
				settled: true,
			});
			await failureHandled(warned, runtimeDir);
			expect(await diskState(metaPath)).toBe("running");
			// Once the directory takes writes again, a request writes the settled record.
			await fs.chmod(dir, 0o755);
			expect(await stateOf(client)).toBe(settled);
			expect(await diskState(metaPath)).toBe(settled);
		} finally {
			restoreWarnings();
			await fs.chmod(dir, 0o755).catch(() => undefined);
			await client.request({ op: "shutdown" }).catch(() => undefined);
			client.close();
			await broker.finished;
			process.title = previousTitle;
			killDaemon(daemon, "SIGKILL");
		}
		await expectNoBrokerLeft(runtimeDir);
	}, 30_000);
}
