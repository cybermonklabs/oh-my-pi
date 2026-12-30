// Integration test: real timers are required (ts-no-test-timers exception). The broker's idle check is a timer
// inside a broker that serves a real socket, and each row asks whether that broker ends: it waits on the broker's
// own `finished` promise with a bound, never on a guessed sleep.
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Process } from "@oh-my-pi/pi-natives";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { createDaemonBrokerClient } from "../../src/launch/client";
import { daemonProcessDomain } from "../../src/launch/presence";
import { startBroker } from "./helpers";

const IDLE_GRACE_MS = 200;
/** How long a broker that nothing holds may take to shut down once its last client is gone: many idle checks. */
const EXIT_BOUND_MS = 4_000;
/** How long a broker must stay up for a hold to count: ten idle checks. */
const HOLD_MS = 2_000;
/** How often the broker checks its runtime dir is still there, which ends a broker a failed row left up. */
const ENDPOINT_CHECK_MS = 250;

/** Whether `finished` settles within `ms`. */
async function settlesWithin(finished: Promise<void>, ms: number): Promise<boolean> {
	const { promise: timedOut, resolve } = Promise.withResolvers<false>();
	const timer = setTimeout(() => resolve(false), ms);
	try {
		const settled = finished.then(
			() => true,
			() => true,
		);
		return await Promise.race([settled, timedOut]);
	} finally {
		clearTimeout(timer);
	}
}

interface IdleBroker {
	clientsDir: string;
	finished: Promise<void>;
}

const brokers: Promise<void>[] = [];
const previousTitle = process.title;

afterEach(async () => {
	vi.restoreAllMocks();
	// A row that failed leaves its broker up. The row's temp dir is gone by now, and the broker's endpoint watch
	// ends a broker whose runtime dir is gone; a client here would start a new broker instead.
	for (const finished of brokers.splice(0)) await settlesWithin(finished, EXIT_BOUND_MS);
	process.title = previousTitle;
});

/** An in-process broker for a new scope in `tempDir`, whose only client has closed after `plant` wrote `clients/`. */
async function idleBroker(tempDir: TempDir, plant: (clientsDir: string) => Promise<unknown>): Promise<IdleBroker> {
	const projectDir = tempDir.join("project");
	const runtimeDir = tempDir.join("runtime");
	await fs.mkdir(projectDir);
	const client = await createDaemonBrokerClient(projectDir, { runtimeDir });
	const { finished } = await startBroker(client, projectDir, runtimeDir, {
		idleGraceMs: IDLE_GRACE_MS,
		endpointCheckMs: ENDPOINT_CHECK_MS,
	});
	brokers.push(finished);
	expect((await client.request({ op: "ping" })).op).toBe("ping");
	const clientsDir = path.join(runtimeDir, "clients");
	await fs.mkdir(clientsDir, { recursive: true, mode: 0o700 });
	await plant(clientsDir);
	client.close();
	return { clientsDir, finished };
}

/** Writes a presence entry as an omp process writes its own, for `pid` with start mark `start`. */
async function plantEntry(clientsDir: string, pid: number, start?: string): Promise<string> {
	const id = `${pid}-planted`;
	const entry = path.join(clientsDir, `${id}.json`);
	await Bun.write(
		entry,
		JSON.stringify({ pid, id, projectDir: "/planted", domain: await daemonProcessDomain(), start }),
	);
	return entry;
}

/** A live process that is not omp, with its start mark. */
function stranger(): { process: Bun.Subprocess<"ignore", "ignore", "ignore">; mark: string } {
	const child = Bun.spawn(["sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
	const mark = Process.fromPid(child.pid)?.startMark;
	if (typeof mark !== "string") {
		child.kill("SIGKILL");
		throw new Error(`UNKNOWN: no start mark for process ${child.pid}`);
	}
	return { process: child, mark };
}

/** Every warning the broker logs from here on, in the array a row reads. `afterEach` restores the logger. */
function captureWarnings(): { message: string; context?: Record<string, unknown> }[] {
	const warnings: { message: string; context?: Record<string, unknown> }[] = [];
	vi.spyOn(logger, "warn").mockImplementation((message: string, context) => {
		warnings.push({ message, context });
	});
	return warnings;
}

describe("an idle project broker and its presence entries", () => {
	it("shuts down within the bound with no entry", async () => {
		using tempDir = TempDir.createSync("@omp-idle-presence-");
		const broker = await idleBroker(tempDir, async () => {});
		expect(await settlesWithin(broker.finished, EXIT_BOUND_MS)).toBe(true);
	}, 15_000);

	it("is not held by an entry whose process is dead", async () => {
		using tempDir = TempDir.createSync("@omp-idle-presence-");
		const done = Bun.spawn(["true"]);
		await done.exited;
		const broker = await idleBroker(tempDir, clientsDir => plantEntry(clientsDir, done.pid));
		expect(await settlesWithin(broker.finished, EXIT_BOUND_MS)).toBe(true);
	}, 15_000);

	it("is held by an entry that is no presence record while it may still be being written, and names it", async () => {
		// An older build writes its entry straight into clients/, so a young entry that is no record can be a live
		// client's write in flight. The same entry, written long ago, no longer holds it (the control).
		using tempDir = TempDir.createSync("@omp-idle-presence-");
		const warnings = captureWarnings();
		let entry = "";
		const broker = await idleBroker(tempDir, async clientsDir => {
			entry = path.join(clientsDir, "torn.json");
			await Bun.write(entry, "{not json");
		});
		const leftEarly = await settlesWithin(broker.finished, HOLD_MS);
		const keptEarly = await fs.exists(entry);
		const old = new Date(Date.now() - 60_000);
		// Where the entry is gone the row has already failed; the age change only sets up the control.
		if (keptEarly) await fs.utimes(entry, old, old);
		expect({
			leftEarly,
			keptEarly,
			named: warnings.find(warning => warning.context?.entry === entry),
			leftOnceOld: await settlesWithin(broker.finished, EXIT_BOUND_MS),
		}).toEqual({
			leftEarly: false,
			keptEarly: true,
			named: {
				message: "Daemon broker kept running: a client presence entry cannot be read",
				context: { entry, reason: "not JSON; written within 30 s, so a write may be in flight" },
			},
			leftOnceOld: true,
		});
	}, 15_000);

	it("removes an entry that is no presence record once it is older than a write takes, and names it", async () => {
		using tempDir = TempDir.createSync("@omp-idle-presence-");
		const warnings = captureWarnings();
		let entry = "";
		const broker = await idleBroker(tempDir, async clientsDir => {
			entry = path.join(clientsDir, "torn.json");
			await Bun.write(entry, '{"pid":1.5}');
			const old = new Date(Date.now() - 60_000);
			await fs.utimes(entry, old, old);
		});
		expect({
			left: await settlesWithin(broker.finished, EXIT_BOUND_MS),
			entryLeft: await fs.exists(entry),
			named: warnings.filter(warning => warning.context?.entry === entry),
		}).toEqual({
			left: true,
			entryLeft: false,
			named: [
				{
					message: "Daemon broker removed a client presence entry that is no record",
					context: { entry, reason: "its pid 1.5 is no process id" },
				},
			],
		});
	}, 15_000);

	it("is held by an entry of a live process that it cannot read, which it leaves where it is", async () => {
		// The broker's idle check is the one path in the product that ends a broker. A read that fails says nothing
		// about the process that wrote the entry, so it may never read as one that is gone.
		// Controls: "is held by an entry whose start mark is its live process's own" (an entry it can read, whose
		// process is live, holds it) and "shuts down within the bound with no entry" (it does leave).
		using tempDir = TempDir.createSync("@omp-idle-presence-");
		const owner = stranger();
		let entry = "";
		try {
			const broker = await idleBroker(tempDir, async clientsDir => {
				entry = await plantEntry(clientsDir, owner.process.pid, owner.mark);
				await fs.chmod(entry, 0o000);
			});
			// The instrument: the row reads nothing unless the entry really cannot be read.
			await expect(fs.readFile(entry)).rejects.toMatchObject({ code: "EACCES" });
			const left = await settlesWithin(broker.finished, HOLD_MS);
			expect({ left, entryLeft: await fs.exists(entry), ownerGone: owner.process.exitCode }).toEqual({
				left: false,
				entryLeft: true,
				ownerGone: null,
			});
		} finally {
			await fs.chmod(entry, 0o600).catch(() => undefined);
			owner.process.kill("SIGKILL");
			await owner.process.exited;
		}
	}, 20_000);

	it("says in the log which entry it could not read", async () => {
		using tempDir = TempDir.createSync("@omp-idle-presence-");
		const warnings = captureWarnings();
		const owner = stranger();
		let entry = "";
		try {
			const broker = await idleBroker(tempDir, async clientsDir => {
				entry = await plantEntry(clientsDir, owner.process.pid, owner.mark);
				await fs.chmod(entry, 0o000);
			});
			await expect(fs.readFile(entry)).rejects.toMatchObject({ code: "EACCES" });
			expect(await settlesWithin(broker.finished, HOLD_MS)).toBe(false);
			expect(warnings).toContainEqual({
				message: "Daemon broker kept running: a client presence entry cannot be read",
				context: { entry, reason: "EACCES" },
			});
			// The control: the entry of a process that ended is removed without a word about it.
			const done = Bun.spawn(["true"]);
			await done.exited;
			const gone = await plantEntry(broker.clientsDir, done.pid);
			await settlesWithin(broker.finished, HOLD_MS);
			expect({
				goneLeft: await fs.exists(gone),
				named: warnings.filter(warning => warning.context?.entry === gone),
			}).toEqual({ goneLeft: false, named: [] });
		} finally {
			await fs.chmod(entry, 0o600).catch(() => undefined);
			owner.process.kill("SIGKILL");
			await owner.process.exited;
		}
	}, 20_000);

	it("is not held by an entry whose pid now names another live process", async () => {
		// An omp killed with SIGKILL leaves its entry; its pid can then name an unrelated process, whose start mark
		// is not the one the entry recorded (here, this test process's).
		using tempDir = TempDir.createSync("@omp-idle-presence-");
		const other = stranger();
		try {
			const recorded = Process.fromPid(process.pid)?.startMark;
			if (typeof recorded !== "string" || recorded === other.mark) {
				throw new Error(`UNKNOWN: no start mark distinct from process ${other.process.pid}'s`);
			}
			const broker = await idleBroker(tempDir, clientsDir => plantEntry(clientsDir, other.process.pid, recorded));
			expect(await settlesWithin(broker.finished, EXIT_BOUND_MS)).toBe(true);
			// The process the pid names ran throughout, so the broker ended on the mark, not on a dead pid.
			expect(other.process.exitCode).toBeNull();
		} finally {
			other.process.kill("SIGKILL");
			await other.process.exited;
		}
	}, 15_000);

	it("is held by an entry whose start mark is its live process's own, until that process ends", async () => {
		using tempDir = TempDir.createSync("@omp-idle-presence-");
		const owner = stranger();
		try {
			const broker = await idleBroker(tempDir, clientsDir => plantEntry(clientsDir, owner.process.pid, owner.mark));
			expect(await settlesWithin(broker.finished, HOLD_MS)).toBe(false);
			owner.process.kill("SIGKILL");
			await owner.process.exited;
			expect(await settlesWithin(broker.finished, EXIT_BOUND_MS)).toBe(true);
		} finally {
			owner.process.kill("SIGKILL");
			await owner.process.exited;
		}
	}, 15_000);
});

describe("an idle check that fails", () => {
	it("is made again: an entry the broker cannot remove holds it only while it cannot be removed", async () => {
		using tempDir = TempDir.createSync("@omp-idle-recheck-");
		// An ended process's entry in a clients dir this process may read but not write: removing the entry throws,
		// so the check fails, and is made again until the dir may be written.
		const done = Bun.spawn(["true"]);
		await done.exited;
		let entry = "";
		const broker = await idleBroker(tempDir, async clientsDir => {
			entry = await plantEntry(clientsDir, done.pid);
			await fs.chmod(clientsDir, 0o500);
		});
		try {
			// The instrument: the dir refuses a write, as it refuses the broker's removal.
			await expect(fs.writeFile(path.join(broker.clientsDir, "probe"), "")).rejects.toMatchObject({
				code: "EACCES",
			});
			expect({ left: await settlesWithin(broker.finished, HOLD_MS), entryLeft: await fs.exists(entry) }).toEqual({
				left: false,
				entryLeft: true,
			});
		} finally {
			await fs.chmod(broker.clientsDir, 0o700);
		}
		expect(await settlesWithin(broker.finished, EXIT_BOUND_MS)).toBe(true);
	}, 15_000);

	it("is made again: a listing of the presence entries that fails for a while", async () => {
		using tempDir = TempDir.createSync("@omp-idle-recheck-");
		const realReaddir = fs.readdir;
		let failing = true;
		let failures = 0;
		let clientsDir = "";
		vi.spyOn(fs, "readdir").mockImplementation((async (...args: Parameters<typeof fs.readdir>) => {
			if (failing && clientsDir !== "" && String(args[0]) === clientsDir) {
				failures++;
				throw Object.assign(new Error("injected listing failure"), { code: "EIO" });
			}
			return realReaddir(...args);
		}) as typeof fs.readdir);
		const broker = await idleBroker(tempDir, async dir => {
			clientsDir = dir;
		});
		expect(await settlesWithin(broker.finished, HOLD_MS)).toBe(false);
		// The instrument: the check reached the listing and failed there.
		expect(failures).toBeGreaterThan(0);
		failing = false;
		expect(await settlesWithin(broker.finished, EXIT_BOUND_MS)).toBe(true);
	}, 15_000);
});
