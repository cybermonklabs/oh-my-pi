import { beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as path from "node:path";
import { Process } from "@oh-my-pi/pi-natives";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { createDaemonBrokerClient } from "../../src/launch/client";
import { daemonBrokerEndpoint, probeBrokerEndpoint } from "../../src/launch/paths";
import {
	daemonProcessDomain,
	hasLiveDaemonProjectPresence,
	pruneDeadDaemonRuntimeDirs,
	readDaemonBrokerLease,
	readLiveDaemonBrokerPid,
	registerDaemonProjectPresence,
} from "../../src/launch/presence";

const STALE = new Date(Date.now() - 30 * 60_000);
/** Namespace identity no process on this host records: a different boot and PID namespace. */
const FOREIGN_DOMAIN = "00000000-0000-0000-0000-000000000000/pid:[1]";
const PRESENCE_WRITER = path.join(import.meta.dir, "..", "fixtures", "daemon-presence-writer.ts");
const STALLED_LISTENER = path.join(import.meta.dir, "..", "fixtures", "stalled-unix-listener.ts");
let deadPid = 0;

beforeAll(async () => {
	// A definitely-dead PID: spawn a process and reap it.
	const proc = Bun.spawn(["true"]);
	await proc.exited;
	deadPid = proc.pid;
});

/**
 * A live process this one may not signal: `process.kill(pid, 0)` fails with EPERM, so it runs under another user.
 * pid 1 first, then on Linux every pid in /proc. Undefined when there is none, as in a container that runs every
 * process as one user.
 */
function otherUserPid(): number | undefined {
	const candidates = [1];
	if (process.platform === "linux") {
		for (const name of fsSync.readdirSync("/proc")) if (/^\d+$/.test(name)) candidates.push(Number(name));
	}
	for (const pid of candidates) {
		try {
			process.kill(pid, 0);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EPERM") return pid;
		}
	}
	return undefined;
}
const OTHER_USER_PID = process.platform === "win32" ? undefined : otherUserPid();

/** A presence record exactly as this process registers one. */
async function ownPresenceRecord(tempRoot: string): Promise<Record<string, unknown>> {
	const template = path.join(tempRoot, "template");
	const registered = await registerDaemonProjectPresence(tempRoot, template);
	const [entry] = await fs.readdir(path.join(template, "clients"));
	const record = (await Bun.file(path.join(template, "clients", entry)).json()) as Record<string, unknown>;
	await registered.close();
	return record;
}

async function scope(
	root: string,
	name: string,
	init: { pid?: number | "dead"; clients?: number[]; stale?: boolean },
): Promise<string> {
	const dir = path.join(root, name);
	await fs.mkdir(path.join(dir, "clients"), { recursive: true });
	if (init.pid !== undefined) {
		const pid = init.pid === "dead" ? deadPid : init.pid;
		await Bun.write(path.join(dir, "broker.pid"), JSON.stringify({ pid, instanceId: name }));
	}
	for (const clientPid of init.clients ?? []) {
		await Bun.write(
			path.join(dir, "clients", `${clientPid}-x.json`),
			JSON.stringify({ pid: clientPid, id: `${clientPid}-x`, projectDir: dir }),
		);
	}
	if (init.stale) await fs.utimes(dir, STALE, STALE);
	return dir;
}

/**
 * The endpoint the prune probes for the scope at `dir`, its parent directory
 * made. When `<dir>/broker.sock` does not fit `sun_path` (a deep temp
 * directory, say), the endpoint is relocated to a shared directory outside the
 * scope, which may not exist yet; a socket bound anywhere else is never probed.
 */
async function scopeEndpoint(dir: string): Promise<string> {
	const endpoint = daemonBrokerEndpoint(dir);
	await fs.mkdir(path.dirname(endpoint), { recursive: true, mode: 0o700 });
	return endpoint;
}

/** Start the stalled listener fixture on `socketPath` once it listens there. */
async function startStalledListener(socketPath: string): Promise<Bun.Subprocess> {
	const listener = Bun.spawn([process.execPath, STALLED_LISTENER, socketPath], { stdout: "pipe", stderr: "inherit" });
	const { value } = await (listener.stdout as ReadableStream<Uint8Array>).getReader().read();
	if (!value) throw new Error("stalled listener exited before listening");
	return listener;
}

/**
 * Connect to a listener that never accepts until its accept queue is full.
 * Returns the sockets holding the queue full and the error code of the first
 * connect it refused.
 */
async function fillAcceptQueue(endpoint: string): Promise<{ held: net.Socket[]; refusal: string | undefined }> {
	const held: net.Socket[] = [];
	for (let attempt = 0; attempt < 10_000; attempt++) {
		const socket = net.createConnection({ path: endpoint });
		const { promise, resolve } = Promise.withResolvers<string | undefined>();
		socket.once("connect", () => resolve(undefined));
		socket.once("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message));
		const refusal = await promise;
		if (refusal !== undefined) return { held, refusal };
		held.push(socket);
	}
	return { held, refusal: undefined };
}

describe("pruneDeadDaemonRuntimeDirs", () => {
	it("removes only scopes with a dead broker, no live clients, and past the stale grace", async () => {
		using tempDir = TempDir.createSync("@omp-daemon-prune-");
		const daemons = path.join(tempDir.path(), "run", "daemons");
		await fs.mkdir(daemons, { recursive: true });

		const current = await scope(daemons, "aaaaaaaaaaaaaaaa", { pid: "dead", stale: true });
		await scope(daemons, "bbbbbbbbbbbbbbbb", { pid: "dead", stale: true });
		await scope(daemons, "cccccccccccccccc", { pid: process.pid, stale: true });
		await scope(daemons, "dddddddddddddddd", { clients: [process.pid], stale: true });
		await scope(daemons, "eeeeeeeeeeeeeeee", { pid: "dead" });
		// Machine-global daemon container must never be swept as a project scope.
		await fs.mkdir(path.join(daemons, "global", "some-service"), { recursive: true });
		await fs.utimes(path.join(daemons, "global"), STALE, STALE);

		await pruneDeadDaemonRuntimeDirs(current);

		const remaining = new Set(await fs.readdir(daemons));
		expect(remaining.has("bbbbbbbbbbbbbbbb")).toBe(false); // pruned
		expect(remaining.has("aaaaaaaaaaaaaaaa")).toBe(true); // never prunes itself
		expect(remaining.has("cccccccccccccccc")).toBe(true); // live broker
		expect(remaining.has("dddddddddddddddd")).toBe(true); // live client presence
		expect(remaining.has("eeeeeeeeeeeeeeee")).toBe(true); // within stale grace
		expect(remaining.has("global")).toBe(true); // non-scope name skipped
	});

	it("does not sweep sibling machine-global service runtimes", async () => {
		using tempDir = TempDir.createSync("@omp-daemon-prune-global-");
		const globalRoot = path.join(tempDir.path(), "run", "daemons", "global");
		const current = await scope(globalRoot, "current-service", { pid: "dead", stale: true });
		const sibling = await scope(globalRoot, "persistent-service", { pid: "dead", stale: true });

		await pruneDeadDaemonRuntimeDirs(current);

		expect(await fs.exists(sibling)).toBe(true);
	});

	it("never sweeps outside the daemons container when a runtime dir is relocated (issue #8721)", async () => {
		using tempDir = TempDir.createSync("@omp-daemon-prune-tmpdir-");
		// Simulate the smoke test relocating its runtime dir directly under a
		// shared temp root full of unrelated, aged directories.
		const fakeTmp = tempDir.path();
		for (const name of ["tmux-1000", "ssh-XVn1oP", "my-build-tree"]) {
			await fs.mkdir(path.join(fakeTmp, name, "src"), { recursive: true });
			await fs.utimes(path.join(fakeTmp, name), STALE, STALE);
		}
		const runtimeDir = path.join(fakeTmp, "omp-daemon-smoke-run-xxxx");
		await fs.mkdir(runtimeDir, { recursive: true });

		await pruneDeadDaemonRuntimeDirs(runtimeDir);

		const remaining = new Set(await fs.readdir(fakeTmp));
		expect(remaining.has("tmux-1000")).toBe(true);
		expect(remaining.has("ssh-XVn1oP")).toBe(true);
		expect(remaining.has("my-build-tree")).toBe(true);
	});

	it("keeps a scope whose broker answers on its endpoint although its recorded pids are not visible here", async () => {
		using tempDir = TempDir.createSync("@omp-daemon-prune-live-");
		const daemons = path.join(tempDir.path(), "run", "daemons");
		const projectDir = path.join(tempDir.path(), "project");
		const live = path.join(daemons, "aaaaaaaaaaaaaaaa");
		const current = path.join(daemons, "bbbbbbbbbbbbbbbb");
		await fs.mkdir(projectDir, { recursive: true });
		await fs.mkdir(current, { recursive: true });
		const owner = await createDaemonBrokerClient(projectDir, { runtimeDir: live, idleGraceMs: 5_000 });
		try {
			await owner.request({ op: "ping" });
			// Seen from another PID namespace sharing this directory, the broker's
			// and its session's pids name no process: `process.kill(pid, 0)` fails
			// exactly as it does for a reaped pid. Records without a namespace
			// identity are what older builds write.
			await Bun.write(path.join(live, "broker.pid"), JSON.stringify({ pid: deadPid }));
			const presence = path.join(live, "clients", `${deadPid}-x.json`);
			await Bun.write(presence, JSON.stringify({ pid: deadPid, id: `${deadPid}-x`, projectDir }));
			await fs.utimes(live, STALE, STALE);

			await pruneDeadDaemonRuntimeDirs(current);

			const fresh = await createDaemonBrokerClient(projectDir, { runtimeDir: live });
			try {
				const ping = await fresh.request({ op: "ping" });
				if (ping.op !== "ping") throw new Error(`unexpected daemon result ${ping.op}`);
				expect(ping.projectDir).toBe(fresh.projectDir);
			} finally {
				fresh.close();
			}
			expect(await fs.exists(presence)).toBe(true);
		} finally {
			try {
				await owner.request({ op: "shutdown" });
			} catch {
				// The broker may already be gone.
			}
			owner.close();
		}
	}, 30_000);

	it("keeps scopes holding records from another PID namespace and still reclaims dead ones from its own", async () => {
		using tempDir = TempDir.createSync("@omp-daemon-prune-foreign-");
		const daemons = path.join(tempDir.path(), "run", "daemons");
		const current = path.join(daemons, "aaaaaaaaaaaaaaaa");
		await fs.mkdir(current, { recursive: true });
		const own = await ownPresenceRecord(tempDir.path());

		// A session in another namespace registered before any broker started.
		const foreignPresence = await scope(daemons, "bbbbbbbbbbbbbbbb", {});
		const foreignEntry = path.join(foreignPresence, "clients", `${deadPid}-x.json`);
		await Bun.write(foreignEntry, JSON.stringify({ ...own, pid: deadPid, domain: FOREIGN_DOMAIN }));
		// A broker in another namespace that holds the lease but is not reachable here.
		const foreignBroker = await scope(daemons, "cccccccccccccccc", {});
		await Bun.write(path.join(foreignBroker, "broker.pid"), JSON.stringify({ pid: deadPid, domain: FOREIGN_DOMAIN }));
		// The same records from this namespace, with their processes gone.
		const ownDead = await scope(daemons, "dddddddddddddddd", {});
		await Bun.write(path.join(ownDead, "clients", `${deadPid}-x.json`), JSON.stringify({ ...own, pid: deadPid }));
		await Bun.write(path.join(ownDead, "broker.pid"), JSON.stringify({ pid: deadPid, domain: own.domain }));
		for (const dir of [foreignPresence, foreignBroker, ownDead]) await fs.utimes(dir, STALE, STALE);

		await pruneDeadDaemonRuntimeDirs(current);

		expect(await fs.exists(foreignEntry)).toBe(true);
		expect(await fs.exists(path.join(foreignBroker, "broker.pid"))).toBe(true);
		expect(await fs.exists(ownDead)).toBe(false);
	});

	it("keeps a scope registered by a process on another platform", async () => {
		using tempDir = TempDir.createSync("@omp-daemon-prune-platform-");
		const daemons = path.join(tempDir.path(), "run", "daemons");
		const current = path.join(daemons, "aaaaaaaaaaaaaaaa");
		const other = path.join(daemons, "bbbbbbbbbbbbbbbb");
		await fs.mkdir(current, { recursive: true });
		// A macOS host and a Linux container sharing one home, say: a pid written
		// on the other platform names nothing here. The writer is killed so its
		// entry stays behind, as it would for a process this sweeper cannot see.
		const platform = process.platform === "darwin" ? "win32" : "darwin";
		const writer = Bun.spawn([process.execPath, PRESENCE_WRITER, platform, tempDir.path(), other], {
			stdout: "pipe",
			stderr: "inherit",
		});
		try {
			await (writer.stdout as ReadableStream<Uint8Array>).getReader().read();
		} finally {
			writer.kill("SIGKILL");
			await writer.exited;
		}
		await fs.utimes(other, STALE, STALE);

		await pruneDeadDaemonRuntimeDirs(current);

		expect(await fs.readdir(path.join(other, "clients"))).toHaveLength(1);
	});

	// Mode bits do not bind root, and on Windows the endpoint is a named pipe, not this socket.
	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"keeps a scope whose endpoint fails the probe for a reason other than nothing listening",
		async () => {
			using tempDir = TempDir.createSync("@omp-daemon-prune-busy-");
			const daemons = path.join(tempDir.path(), "run", "daemons");
			const current = path.join(daemons, "aaaaaaaaaaaaaaaa");
			await fs.mkdir(current, { recursive: true });
			const busy = await scope(daemons, "bbbbbbbbbbbbbbbb", { pid: "dead", clients: [deadPid] });
			const endpoint = await scopeEndpoint(busy);
			const server = net.createServer(socket => socket.destroy());
			const listening = Promise.withResolvers<void>();
			server.listen(endpoint, () => listening.resolve());
			await listening.promise;
			try {
				// A live listener this process may not connect to (EACCES), which says
				// nothing about whether the broker is gone. (Bun reports a full accept
				// queue as ECONNREFUSED instead; a test below covers that.)
				await fs.chmod(endpoint, 0o000);
				await fs.utimes(busy, STALE, STALE);

				await pruneDeadDaemonRuntimeDirs(current);

				expect(await fs.exists(busy)).toBe(true);
			} finally {
				server.close();
				// A relocated endpoint outlives the temp directory.
				await fs.rm(endpoint, { force: true });
			}
		},
	);

	// EPERM does not bind root, and Windows never assigns pid 1.
	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"keeps a scope whose recorded process runs under another user",
		async () => {
			using tempDir = TempDir.createSync("@omp-daemon-prune-uid-");
			const daemons = path.join(tempDir.path(), "run", "daemons");
			const current = path.join(daemons, "aaaaaaaaaaaaaaaa");
			await fs.mkdir(current, { recursive: true });
			const own = await ownPresenceRecord(tempDir.path());
			const otherUser = await scope(daemons, "bbbbbbbbbbbbbbbb", {});
			// pid 1 runs as root: `process.kill(1, 0)` fails with EPERM, which means it exists. The entry records
			// pid 1's own start mark (none when this process cannot read it), as an omp running as pid 1 writes it.
			const entry = path.join(otherUser, "clients", "1-x.json");
			const start = Process.fromPid(1)?.startMark ?? undefined;
			await Bun.write(entry, JSON.stringify({ ...own, pid: 1, start }));
			await fs.utimes(otherUser, STALE, STALE);

			await pruneDeadDaemonRuntimeDirs(current);

			expect(await fs.exists(entry)).toBe(true);
		},
	);

	// The row above names pid 1, which in a container may run as this process's own user. This one records a process
	// that `process.kill(pid, 0)` refuses with EPERM. Where no such process exists it skips: no result, not a pass.
	it.skipIf(OTHER_USER_PID === undefined)(
		"keeps a scope whose recorded process this process may not signal (EPERM)",
		async () => {
			const pid = OTHER_USER_PID;
			if (pid === undefined) throw new Error("UNKNOWN: no process of another user");
			expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "EPERM" }));
			using tempDir = TempDir.createSync("@omp-daemon-prune-eperm-");
			const daemons = path.join(tempDir.path(), "run", "daemons");
			const current = path.join(daemons, "aaaaaaaaaaaaaaaa");
			await fs.mkdir(current, { recursive: true });
			const own = await ownPresenceRecord(tempDir.path());
			const otherUser = await scope(daemons, "bbbbbbbbbbbbbbbb", {});
			const entry = path.join(otherUser, "clients", `${pid}-x.json`);
			const start = Process.fromPid(pid)?.startMark ?? undefined;
			await Bun.write(entry, JSON.stringify({ ...own, pid, start }));
			await fs.utimes(otherUser, STALE, STALE);

			await pruneDeadDaemonRuntimeDirs(current);

			expect(await fs.exists(entry)).toBe(true);
		},
	);

	// Mode bits do not bind root, and Windows has no POSIX modes.
	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"keeps scopes whose broker lease or presence entry this process cannot read",
		async () => {
			using tempDir = TempDir.createSync("@omp-daemon-prune-unreadable-");
			const daemons = path.join(tempDir.path(), "run", "daemons");
			const current = path.join(daemons, "aaaaaaaaaaaaaaaa");
			await fs.mkdir(current, { recursive: true });
			// Records of this live process that the sweeper may not read, as when a
			// read fails for any reason but a missing file: their process can be
			// proven neither alive nor dead.
			const own = await ownPresenceRecord(tempDir.path());
			const presenceScope = await scope(daemons, "bbbbbbbbbbbbbbbb", {});
			const entry = path.join(presenceScope, "clients", `${process.pid}-x.json`);
			await Bun.write(entry, JSON.stringify(own));
			await fs.chmod(entry, 0o000);
			const leaseScope = await scope(daemons, "cccccccccccccccc", {});
			const lease = path.join(leaseScope, "broker.pid");
			await Bun.write(lease, JSON.stringify({ pid: process.pid, domain: own.domain }));
			await fs.chmod(lease, 0o000);
			for (const dir of [presenceScope, leaseScope]) await fs.utimes(dir, STALE, STALE);

			await pruneDeadDaemonRuntimeDirs(current);

			expect({ entry: await fs.exists(entry), lease: await fs.exists(lease) }).toEqual({ entry: true, lease: true });
		},
	);

	// On Windows the endpoint is a named pipe, not this socket.
	it.skipIf(process.platform === "win32")(
		"keeps a scope whose live broker refuses connections behind a lease without a domain, and still reclaims a dead one",
		async () => {
			using tempDir = TempDir.createSync("@omp-daemon-prune-backlog-");
			const daemons = path.join(tempDir.path(), "run", "daemons");
			const current = path.join(daemons, "aaaaaaaaaaaaaaaa");
			await fs.mkdir(current, { recursive: true });
			const own = await ownPresenceRecord(tempDir.path());
			// A live broker from an older build in another PID namespace: its lease
			// records no domain, and its pid names no process here.
			const busy = await scope(daemons, "bbbbbbbbbbbbbbbb", { pid: "dead" });
			// A broker of this namespace that died without cleaning up, leaving its
			// socket file behind.
			const crashed = await scope(daemons, "cccccccccccccccc", {});
			await Bun.write(path.join(crashed, "broker.pid"), JSON.stringify({ pid: deadPid, domain: own.domain }));
			// The same leftover socket behind a lease without a domain: a refused
			// connect cannot tell a dead older broker from a live one in another PID
			// namespace that refuses, so the scope stays.
			const legacy = await scope(daemons, "dddddddddddddddd", { pid: "dead" });
			const endpoints = await Promise.all([busy, crashed, legacy].map(scopeEndpoint));
			const [busyEndpoint, crashedEndpoint, legacyEndpoint] = endpoints;
			let held: net.Socket[] = [];
			let busyListener: Bun.Subprocess | undefined;
			try {
				const crashedListener = await startStalledListener(crashedEndpoint);
				crashedListener.kill("SIGKILL");
				await crashedListener.exited;
				const legacyListener = await startStalledListener(legacyEndpoint);
				legacyListener.kill("SIGKILL");
				await legacyListener.exited;
				busyListener = await startStalledListener(busyEndpoint);
				// Once the busy broker's accept queue is full, a node:net connect to it
				// is refused exactly as one to the dead broker's socket is. (The prune's
				// own probe may see EAGAIN there instead, depending on the platform.)
				const queue = await fillAcceptQueue(busyEndpoint);
				held = queue.held;
				expect(queue.refusal).toBe("ECONNREFUSED");
				for (const dir of [busy, crashed, legacy]) await fs.utimes(dir, STALE, STALE);

				await pruneDeadDaemonRuntimeDirs(current);

				expect({
					busy: await fs.exists(busy),
					legacy: await fs.exists(legacy),
					crashed: await fs.exists(crashed),
				}).toEqual({ busy: true, legacy: true, crashed: false });
			} finally {
				for (const socket of held) socket.destroy();
				if (busyListener) {
					busyListener.kill("SIGKILL");
					await busyListener.exited;
				}
				// A relocated endpoint outlives the temp directory.
				for (const endpoint of endpoints) await fs.rm(endpoint, { force: true });
			}
		},
		30_000,
	);

	it("does nothing when the runtime root does not exist", async () => {
		using tempDir = TempDir.createSync("@omp-daemon-prune-missing-");
		const current = path.join(tempDir.path(), "run", "daemons", "hash0000000000000");
		await expect(pruneDeadDaemonRuntimeDirs(current)).resolves.toBeUndefined();
	});

	// A scope is removed only where its lease is read whole AND the process it names is shown gone. The reader's
	// probe: a lease whose pid is no process id read as a dead process, and the scope went with it.
	describe("and a lease that does not show its broker gone", () => {
		/** A scope past the stale grace, with no client and no socket: only `broker.pid` can show it gone. */
		async function staleScope(root: string, label: string, body: string): Promise<string> {
			const dir = path.join(root, label.repeat(16));
			await fs.mkdir(dir, { recursive: true });
			await fs.writeFile(path.join(dir, "broker.pid"), body);
			await fs.utimes(dir, STALE, STALE);
			expect(await probeBrokerEndpoint(daemonBrokerEndpoint(dir))).toBe("absent");
			return dir;
		}

		it("keeps an old scope whose broker.pid holds a number that cannot be a pid", async () => {
			using tempDir = TempDir.createSync("@omp-daemon-prune-invalid-pid-");
			const root = path.join(tempDir.path(), "run", "daemons");
			const domain = await daemonProcessDomain();
			const scope = await staleScope(root, "a", JSON.stringify({ pid: 1.5, domain }));
			expect(await readDaemonBrokerLease(scope)).toMatchObject({ state: "unreadable" });

			await pruneDeadDaemonRuntimeDirs(path.join(root, "current"));

			expect(await fs.exists(path.join(scope, "broker.pid"))).toBe(true);
		});

		it("keeps torn JSON and a live pid from another boot, and still reclaims an ended pid (control)", async () => {
			using tempDir = TempDir.createSync("@omp-daemon-prune-torn-");
			const root = path.join(tempDir.path(), "run", "daemons");
			const domain = await daemonProcessDomain();
			const torn = await staleScope(root, "b", '{"pid":');
			const foreign = await staleScope(root, "c", JSON.stringify({ pid: process.pid, domain: FOREIGN_DOMAIN }));
			const dead = await staleScope(root, "d", JSON.stringify({ pid: deadPid, domain }));
			expect({
				torn: await readDaemonBrokerLease(torn),
				foreign: (await readDaemonBrokerLease(foreign)).state,
				dead: (await readDaemonBrokerLease(dead)).state,
			}).toMatchObject({ torn: { state: "unreadable" }, foreign: "foreign", dead: "dead" });

			await pruneDeadDaemonRuntimeDirs(path.join(root, "current"));

			expect({
				torn: await fs.exists(torn),
				foreign: await fs.exists(foreign),
				dead: await fs.exists(dead),
			}).toEqual({ torn: true, foreign: true, dead: false });
		});

		// The same pid in a client presence entry, with no broker.pid: the sweep keeps the scope, while the broker's
		// own idle check (the control) removes the entry, written long ago, as no record, and does not count it.
		it("keeps an old scope whose client presence entry holds a number that cannot be a pid", async () => {
			using tempDir = TempDir.createSync("@omp-daemon-prune-invalid-client-");
			const root = path.join(tempDir.path(), "run", "daemons");
			const own = await ownPresenceRecord(tempDir.path());
			const dir = path.join(root, "f".repeat(16));
			const entry = path.join(dir, "clients", "invalid.json");
			await fs.mkdir(path.dirname(entry), { recursive: true });
			await Bun.write(entry, JSON.stringify({ ...own, pid: 1.5 }));
			await fs.utimes(entry, STALE, STALE);
			await fs.utimes(dir, STALE, STALE);
			expect(await probeBrokerEndpoint(daemonBrokerEndpoint(dir))).toBe("absent");

			await pruneDeadDaemonRuntimeDirs(path.join(root, "current"));
			const sweptKept = await fs.exists(entry);
			const counted = await hasLiveDaemonProjectPresence(dir);

			expect({ sweptKept, counted, idleCheckKept: await fs.exists(entry) }).toEqual({
				sweptKept: true,
				counted: false,
				idleCheckKept: false,
			});
		});

		it("says where the operator reads it which scope it kept and why", async () => {
			using tempDir = TempDir.createSync("@omp-daemon-prune-warns-");
			const root = path.join(tempDir.path(), "run", "daemons");
			const domain = await daemonProcessDomain();
			const kept = await staleScope(root, "e", JSON.stringify({ pid: 1.5, domain }));
			const reclaimed = await staleScope(root, "f", JSON.stringify({ pid: deadPid, domain }));
			const warnings: { message: string; context?: Record<string, unknown> }[] = [];
			const warn = spyOn(logger, "warn").mockImplementation((message: string, context) => {
				warnings.push({ message, context });
			});
			try {
				await pruneDeadDaemonRuntimeDirs(path.join(root, "current"));
			} finally {
				warn.mockRestore();
			}

			// The control: the scope it did remove is named in no warning.
			expect({
				kept: warnings.filter(entry => entry.context?.dir === kept),
				reclaimed: warnings.filter(entry => entry.context?.dir === reclaimed),
				scopes: { kept: await fs.exists(kept), reclaimed: await fs.exists(reclaimed) },
			}).toEqual({
				kept: [
					{
						message: "Kept daemon runtime dir: whether its broker is gone is not known",
						context: { dir: kept, reason: "broker.pid unreadable: its pid 1.5 is no process id" },
					},
				],
				reclaimed: [],
				scopes: { kept: true, reclaimed: false },
			});
		});
	});
});

describe("hasLiveDaemonProjectPresence", () => {
	it("leaves presence from another PID namespace in place without counting it, and removes its own dead entries", async () => {
		using tempDir = TempDir.createSync("@omp-daemon-presence-idle-");
		const own = await ownPresenceRecord(tempDir.path());
		const runtimeDir = path.join(tempDir.path(), "scope");
		const foreignEntry = path.join(runtimeDir, "clients", `${deadPid}-foreign.json`);
		const ownDeadEntry = path.join(runtimeDir, "clients", `${deadPid}-own.json`);
		await Bun.write(foreignEntry, JSON.stringify({ ...own, pid: deadPid, domain: FOREIGN_DOMAIN }));
		await Bun.write(ownDeadEntry, JSON.stringify({ ...own, pid: deadPid }));

		// The broker's idle check: an entry it cannot prove alive does not keep it up,
		expect(await hasLiveDaemonProjectPresence(runtimeDir)).toBe(false);
		// but one it cannot prove dead stays for later sweeps, which keep its scope.
		expect(await fs.exists(foreignEntry)).toBe(true);
		expect(await fs.exists(ownDeadEntry)).toBe(false);
	});

	// An entry that is no record, as an older build's write in flight leaves it, dated `offsetMs` from now. Its age
	// is the time since that write, never negative: a wall clock stepped back since the write leaves it dated ahead
	// of this clock, and it was written no earlier than now.
	for (const [label, offsetMs, held] of [
		["dated 60 s ahead of this clock", 60_000, true],
		["written 2 s ago (control)", -2_000, true],
		["written 60 s ago (control)", -60_000, false],
	] as const) {
		it(`${held ? "is held by, and keeps," : "removes"} an entry that is no record ${label}`, async () => {
			using tempDir = TempDir.createSync("@omp-daemon-presence-clock-");
			const runtimeDir = path.join(tempDir.path(), "scope");
			const entry = path.join(runtimeDir, "clients", "partial.json");
			await fs.mkdir(path.dirname(entry), { recursive: true });
			await fs.writeFile(entry, '{"pid":');
			const written = new Date(Date.now() + offsetMs);
			await fs.utimes(entry, written, written);
			// The instrument: the file carries a date on the side of this clock the row means.
			const writtenMs = (await fs.stat(entry)).mtimeMs;
			expect(Math.sign(writtenMs - Date.now())).toBe(Math.sign(offsetMs));
			const warnings: { message: string; context?: Record<string, unknown> }[] = [];
			const warn = spyOn(logger, "warn").mockImplementation((message: string, context) => {
				warnings.push({ message, context });
			});
			let holds: boolean;
			try {
				holds = await hasLiveDaemonProjectPresence(runtimeDir);
			} finally {
				warn.mockRestore();
			}

			const reason =
				offsetMs > 0
					? `not JSON; dated ${new Date(writtenMs).toISOString()}, ahead of this clock, so a write may be in flight`
					: held
						? "not JSON; written within 30 s, so a write may be in flight"
						: "not JSON";
			expect({ holds, kept: await fs.exists(entry), warnings }).toEqual({
				holds: held,
				kept: held,
				warnings: [
					{
						message: held
							? "Daemon broker kept running: a client presence entry cannot be read"
							: "Daemon broker removed a client presence entry that is no record",
						context: { entry, reason },
					},
				],
			});
		});
	}
});

describe("registerDaemonProjectPresence", () => {
	// An entry that is no record holds the broker only for a grace, since an older build may still be writing it.
	// An entry this build writes must never look like one: it arrives in clients/ whole, by a rename.
	it("writes its entry outside clients/ and renames it in whole, leaving nothing else behind", async () => {
		using tempDir = TempDir.createSync("@omp-daemon-presence-write-");
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "scope");
		const clientsDir = path.join(runtimeDir, "clients");
		await fs.mkdir(projectDir, { recursive: true });
		const writtenIn: string[] = [];
		const renamedInto: string[] = [];
		const realWriteFile = fs.writeFile;
		const realRename = fs.rename;
		const writes = spyOn(fs, "writeFile").mockImplementation((async (...args: Parameters<typeof fs.writeFile>) => {
			writtenIn.push(path.dirname(String(args[0])));
			return realWriteFile(...args);
		}) as typeof fs.writeFile);
		const renames = spyOn(fs, "rename").mockImplementation((async (...args: Parameters<typeof fs.rename>) => {
			renamedInto.push(path.dirname(String(args[1])));
			return realRename(...args);
		}) as typeof fs.rename);
		let presence: Awaited<ReturnType<typeof registerDaemonProjectPresence>>;
		try {
			presence = await registerDaemonProjectPresence(projectDir, runtimeDir);
		} finally {
			writes.mockRestore();
			renames.mockRestore();
		}
		try {
			const entries = await fs.readdir(clientsDir);
			const entry = path.join(clientsDir, entries[0] ?? "UNKNOWN: no entry");
			const record = (await Bun.file(entry).json()) as { pid?: unknown };
			expect({
				writtenInClients: writtenIn.filter(dir => dir === clientsDir),
				renamedIntoClients: renamedInto.filter(dir => dir === clientsDir).length,
				entries: entries.length,
				pid: record.pid,
				mode: process.platform === "win32" ? "n/a" : (await fs.stat(entry)).mode & 0o777,
				leftBeside: (await fs.readdir(runtimeDir)).filter(name => name !== "clients"),
			}).toEqual({
				writtenInClients: [],
				renamedIntoClients: 1,
				entries: 1,
				pid: process.pid,
				mode: process.platform === "win32" ? "n/a" : 0o600,
				leftBeside: [],
			});
		} finally {
			await presence.close();
		}
	});
});

describe("a broker lease and the pid it records", () => {
	/** A real broker's own `broker.pid`, read while it runs in this test's runtime dir, and what ends that broker. */
	async function leaseRecord(
		tempDir: TempDir,
		runtimeDir: string,
	): Promise<{ record: Record<string, unknown>; pid: number; close: () => Promise<void> }> {
		const projectDir = path.join(tempDir.path(), "project");
		await fs.mkdir(projectDir, { recursive: true });
		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: 5_000 });
		let broker: Process | null = null;
		const close = async (): Promise<void> => {
			await client.request({ op: "shutdown" }).catch(() => undefined);
			client.close();
			if (broker && !(await broker.waitForExit({ timeoutMs: 10_000 }))) {
				await broker.terminate({ group: true, gracefulMs: 0, timeoutMs: 2_000 });
			}
		};
		try {
			const ping = await client.request({ op: "ping" });
			if (ping.op !== "ping" || ping.pid === undefined) throw new Error("UNKNOWN: the broker named no process");
			broker = Process.fromPid(ping.pid);
			const record = (await Bun.file(path.join(runtimeDir, "broker.pid")).json()) as Record<string, unknown>;
			return { record, pid: ping.pid, close };
		} catch (error) {
			await close();
			throw error;
		}
	}

	it("records the broker's own start mark, so a process that reuses the pid is not that broker", async () => {
		using tempDir = TempDir.createSync("@omp-broker-lease-mark-");
		const lease = await leaseRecord(tempDir, path.join(tempDir.path(), "run", "daemons", "aaaaaaaaaaaaaaaa"));
		try {
			expect(lease.record.start).toBe(Process.fromPid(lease.pid)?.startMark ?? "UNKNOWN: no mark for the broker");
		} finally {
			await lease.close();
		}
	}, 30_000);

	// Each row plants the record a real broker wrote, then names in it a process that is not that broker: what the
	// scope holds once the broker is gone. `omp ps` names the broker readLiveDaemonBrokerPid names: both read the
	// record through readDaemonBrokerLease.
	const cases = [
		{
			row: "reclaims a scope whose broker.pid names, by the broker's pid, an unrelated live process",
			pid: "live",
			start: "broker",
			reclaimed: true,
		},
		{
			row: "reclaims a scope whose broker.pid names a process that has ended (control)",
			pid: "dead",
			start: "broker",
			reclaimed: true,
		},
		{
			row: "keeps a scope whose broker.pid names a live process by that process's own mark (control)",
			pid: "live",
			start: "own",
			reclaimed: false,
		},
		{
			row: "keeps, by the pid alone, a scope whose broker.pid has no mark, as an older build wrote it",
			pid: "live",
			start: "none",
			reclaimed: false,
		},
	] as const;
	for (const { row, pid: named, start: mark, reclaimed } of cases) {
		it(
			row,
			async () => {
				using tempDir = TempDir.createSync("@omp-daemon-prune-reused-");
				const daemons = path.join(tempDir.path(), "run", "daemons");
				const current = path.join(daemons, "aaaaaaaaaaaaaaaa");
				const left = path.join(daemons, "bbbbbbbbbbbbbbbb");
				await fs.mkdir(current, { recursive: true });
				await fs.mkdir(path.join(left, "clients"), { recursive: true });
				const lease = await leaseRecord(tempDir, path.join(daemons, "cccccccccccccccc"));
				await lease.close();
				const stranger = Bun.spawn(["sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
				try {
					const pid = named === "live" ? stranger.pid : deadPid;
					const start =
						mark === "broker"
							? lease.record.start
							: mark === "own"
								? (Process.fromPid(stranger.pid)?.startMark ?? undefined)
								: undefined;
					await Bun.write(path.join(left, "broker.pid"), JSON.stringify({ ...lease.record, pid, start }));
					await fs.utimes(left, STALE, STALE);
					const namedByPs = await readLiveDaemonBrokerPid(left);

					await pruneDeadDaemonRuntimeDirs(current);

					// The instrument: the process the record names ran throughout.
					expect({ scopeLeft: await fs.exists(left), namedByPs, strangerExit: stranger.exitCode }).toEqual({
						scopeLeft: !reclaimed,
						namedByPs: reclaimed ? undefined : pid,
						strangerExit: null,
					});
				} finally {
					stranger.kill("SIGKILL");
					await stranger.exited;
				}
			},
			30_000,
		);
	}

	// The lease names this test's own process by its pid and start mark; only the PID namespace it records differs. A
	// lease from another namespace names a process there, which the same pid and mark here say nothing about.
	for (const namespace of ["this", "another"] as const) {
		it(`${namespace === "this" ? "names" : "names no"} broker for a live pid and start mark recorded in ${namespace} PID namespace${namespace === "this" ? " (control)" : ""}, and keeps its scope`, async () => {
			using tempDir = TempDir.createSync("@omp-daemon-lease-domain-");
			const daemons = path.join(tempDir.path(), "run", "daemons");
			const current = path.join(daemons, "aaaaaaaaaaaaaaaa");
			const leased = path.join(daemons, "bbbbbbbbbbbbbbbb");
			await fs.mkdir(current, { recursive: true });
			await fs.mkdir(path.join(leased, "clients"), { recursive: true });
			const start = Process.fromPid(process.pid)?.startMark;
			if (!start) throw new Error("UNKNOWN: this process has no start mark");
			const domain = await daemonProcessDomain();
			// On Linux the next PID namespace of the same boot, as a container on this host records it; elsewhere a
			// namespace no process here records.
			const linux = /^(.+\/pid:\[)(\d+)(\])$/.exec(domain);
			const another = linux ? `${linux[1]}${BigInt(linux[2]) + 1n}${linux[3]}` : FOREIGN_DOMAIN;
			const recorded = namespace === "this" ? domain : another;
			await Bun.write(
				path.join(leased, "broker.pid"),
				JSON.stringify({ pid: process.pid, start, domain: recorded }),
			);
			await fs.utimes(leased, STALE, STALE);

			await pruneDeadDaemonRuntimeDirs(current);

			expect({ namedByPs: await readLiveDaemonBrokerPid(leased), scopeKept: await fs.exists(leased) }).toEqual({
				namedByPs: namespace === "this" ? process.pid : undefined,
				scopeKept: true,
			});
		});
	}

	// `kill(0, 0)` signals this process's own group and `kill(-1, 0)` every process it may signal: both succeed, so a
	// pid that is no process id must never reach the liveness check, in either reader.
	it("names no broker for a broker.pid whose pid is 0 or -1, as the lease reads it, and none for an ended one (control)", async () => {
		using tempDir = TempDir.createSync("@omp-daemon-lease-pid-");
		const domain = await daemonProcessDomain();
		const read = async (pid: number) => {
			const dir = path.join(tempDir.path(), `pid${pid}`);
			await fs.mkdir(dir, { recursive: true });
			await Bun.write(path.join(dir, "broker.pid"), JSON.stringify({ pid, domain }));
			const lease = await readDaemonBrokerLease(dir);
			const why = lease.state === "unreadable" ? lease.why : undefined;
			return { named: await readLiveDaemonBrokerPid(dir), lease: lease.state, why };
		};
		expect({ zero: await read(0), negative: await read(-1), ended: await read(deadPid) }).toEqual({
			zero: { named: undefined, lease: "unreadable", why: "its pid 0 is no process id" },
			negative: { named: undefined, lease: "unreadable", why: "its pid -1 is no process id" },
			ended: { named: undefined, lease: "dead", why: undefined },
		});
	});
});
