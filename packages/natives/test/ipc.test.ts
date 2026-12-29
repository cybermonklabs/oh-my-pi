import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { dlopen, FFIType } from "bun:ffi";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	IpcConnection,
	type IpcConnectOptions,
	type IpcListenOptions,
	IpcServer,
	ipcEndpoint,
	ipcRemoveBindLock,
} from "../native/index.js";

const isWindows = process.platform === "win32";
const isLinux = process.platform === "linux";
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function tempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ipc-"));
	cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
	return dir;
}

async function endpointIn(): Promise<string> {
	return ipcEndpoint(await tempDir(), `ep-${process.pid}-${cleanups.length}`);
}

async function listen(
	endpoint: string,
	options: IpcListenOptions,
	onConnection: (connection: IpcConnection) => void,
): Promise<IpcServer> {
	const server = await IpcServer.listen(endpoint, options, onConnection);
	cleanups.push(() => server.close());
	return server;
}

async function connect(endpoint: string, options: IpcConnectOptions): Promise<IpcConnection> {
	const connection = await IpcConnection.connect(endpoint, options);
	cleanups.push(() => connection.destroy());
	return connection;
}

async function rejection(promise: Promise<unknown>): Promise<Error & { code?: string }> {
	try {
		await promise;
	} catch (error) {
		return error as Error & { code?: string };
	}
	throw new Error("expected rejection");
}

/** Frames and the close of one started lines connection, in arrival order. */
interface Recorded {
	events: string[];
	closes: number;
	reason: string | null | undefined;
	closed: Promise<void>;
	/** Resolves once at least `count` events (frames + close) arrived. */
	until(count: number): Promise<void>;
}

function record(connection: IpcConnection): Recorded {
	const closed = Promise.withResolvers<void>();
	const waiters: { count: number; resolve: () => void }[] = [];
	const recorded: Recorded = {
		events: [],
		closes: 0,
		reason: undefined,
		closed: closed.promise,
		until(count) {
			if (recorded.events.length >= count) return Promise.resolve();
			const waiter = Promise.withResolvers<void>();
			waiters.push({ count, resolve: waiter.resolve });
			return waiter.promise;
		},
	};
	const push = (event: string) => {
		recorded.events.push(event);
		for (const waiter of waiters) if (recorded.events.length >= waiter.count) waiter.resolve();
	};
	connection.start(push, reason => {
		recorded.closes++;
		recorded.reason = reason;
		push("<close>");
		closed.resolve();
	});
	return recorded;
}

/** Server whose accepted connections resolve `accepted` in order. */
async function acceptingServer(endpoint: string, options: IpcListenOptions) {
	const accepted = Promise.withResolvers<IpcConnection>();
	const server = await listen(endpoint, options, connection => accepted.resolve(connection));
	return { server, accepted: accepted.promise };
}

/** Leave a socket file with no listener behind by SIGKILLing its owner. */
async function staleSocket(endpoint: string): Promise<void> {
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`require("node:net").createServer().listen(${JSON.stringify(endpoint)}, () => process.kill(process.pid, "SIGKILL"))`,
		],
		{ stdout: "ignore", stderr: "ignore" },
	);
	await child.exited;
	expect((await fs.lstat(endpoint)).isSocket()).toBe(true);
}

/** flock(2) from the C library, so a case can hold a bind lock the way a binder does. */
function libcFlock(): (fd: number, operation: number) => number {
	for (const name of ["libc.so.6", "libc.so", "/usr/lib/libSystem.B.dylib"]) {
		try {
			const libc = dlopen(name, { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
			return (fd, operation) => libc.symbols.flock(fd, operation);
		} catch {}
	}
	throw new Error("no C library with flock");
}
const LOCK_EX = 2;

/** How many of this process's descriptors name `file` (Linux /proc). */
function descriptorsNaming(file: string): number {
	let count = 0;
	for (const fd of fsSync.readdirSync("/proc/self/fd")) {
		try {
			if (fsSync.readlinkSync(`/proc/self/fd/${fd}`) === file) count++;
		} catch {}
	}
	return count;
}

/**
 * Bind `endpoint` in a child process and wait at most `ms` for it to settle. A bind that does not settle is
 * killed; the result then has `settled: false`. Real time is the subject: a bind that loops has no other sign.
 */
async function bindInChild(endpoint: string, ms = 10_000) {
	const nativeModule = path.join(import.meta.dir, "../native/index.js");
	const script = `
		const { IpcServer } = require(${JSON.stringify(nativeModule)});
		IpcServer.listen(${JSON.stringify(endpoint)}, { framing: "lines" }, () => {}).then(
			async server => { console.log(JSON.stringify({ listening: true })); await server.close(); },
			error => console.log(JSON.stringify({ code: error.code, message: error.message })),
		);
	`;
	const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
	const settled = await Promise.race([child.exited.then(() => true), Bun.sleep(ms).then(() => false)]);
	if (!settled) {
		child.kill("SIGKILL");
		await child.exited;
	}
	const out = (await new Response(child.stdout).text()).trim();
	return { settled, outcome: out ? (JSON.parse(out) as { listening?: true; code?: string; message?: string }) : null };
}

describe("native IPC", () => {
	test("lines echo round-trip", async () => {
		const endpoint = await endpointIn();
		await listen(endpoint, { framing: "lines" }, connection => {
			connection.start(
				line => connection.send(`echo:${line}`),
				() => {},
			);
		});
		const client = await connect(endpoint, { framing: "lines" });
		const seen = record(client);
		expect(client.send("hello")).toBe(true);
		expect(client.send("wörld ✓")).toBe(true);
		await seen.until(2);
		expect(seen.events).toEqual(["echo:hello", "echo:wörld ✓"]);
		expect(() => client.send("bad\nline")).toThrow(TypeError);
		expect(() => client.send(new Uint8Array([1]))).toThrow(TypeError);
		expect(() =>
			client.startRaw(
				() => {},
				() => {},
			),
		).toThrow(TypeError);
	});

	test("raw round-trip", async () => {
		const endpoint = await endpointIn();
		await listen(endpoint, { framing: "raw" }, connection => {
			connection.startRaw(
				chunk => connection.send(chunk),
				() => {},
			);
		});
		const client = await connect(endpoint, { framing: "raw" });
		const payload = Uint8Array.from({ length: 70_000 }, (_, i) => (i * 7) % 256);
		const expected = [...payload, 0xc3, 0xbf];
		const received: number[] = [];
		const done = Promise.withResolvers<void>();
		client.startRaw(
			chunk => {
				expect(chunk).toBeInstanceOf(Uint8Array);
				received.push(...chunk);
				if (received.length >= expected.length) done.resolve();
			},
			() => {},
		);
		client.send(payload.subarray(0, 3));
		client.send(payload.subarray(3));
		client.send("\u00ff");
		await done.promise;
		expect(received).toEqual(expected);
		expect(() =>
			client.start(
				() => {},
				() => {},
			),
		).toThrow(TypeError);
	});

	test("frames sent before start() are delivered", async () => {
		const endpoint = await endpointIn();
		const { accepted } = await acceptingServer(endpoint, { framing: "lines" });
		const client = await connect(endpoint, { framing: "lines" });
		client.send("one");
		client.send("two");
		client.end();
		await client.drained();
		const seen = record(await accepted);
		await seen.closed;
		expect(seen.events).toEqual(["one", "two", "<close>"]);
		expect(seen.reason).toBeNull();
		expect(() => record(client)).not.toThrow();
		expect(() =>
			client.start(
				() => {},
				() => {},
			),
		).toThrow();
	});

	test("listen on a live endpoint rejects EADDRINUSE", async () => {
		const endpoint = await endpointIn();
		await listen(endpoint, { framing: "lines" }, () => {});
		const error = await rejection(IpcServer.listen(endpoint, { framing: "lines" }, () => {}));
		expect(error.code).toBe("EADDRINUSE");
	});

	// Two binders of one path lock `<path>.bind.lock` while they bind; the file lasts only for the bind. A path too
	// long for sun_path is relocated into /tmp/omp-<euid>, which every process shares, so a lock left there stays.
	test.skipIf(isWindows)("a bind leaves no lock file, when it listens and when it rejects", async () => {
		const near = await endpointIn();
		const relocated = ipcEndpoint(await tempDir(), `ep-${"x".repeat(120)}`);
		expect(relocated.startsWith(`/tmp/omp-${process.geteuid?.()}/`)).toBe(true);
		for (const endpoint of [near, relocated]) {
			await listen(endpoint, { framing: "lines" }, () => {});
			expect(await Bun.file(`${endpoint}.bind.lock`).exists()).toBe(false);
			const error = await rejection(IpcServer.listen(endpoint, { framing: "lines" }, () => {}));
			expect(error.code).toBe("EADDRINUSE");
			expect(await Bun.file(`${endpoint}.bind.lock`).exists()).toBe(false);
		}
	});

	test.skipIf(isWindows)(
		"of two binds on one path at once, one listens and the other rejects EADDRINUSE",
		async () => {
			const endpoint = await endpointIn();
			const results = await Promise.allSettled([
				IpcServer.listen(endpoint, { framing: "lines" }, () => {}),
				IpcServer.listen(endpoint, { framing: "lines" }, () => {}),
			]);
			for (const result of results) {
				if (result.status === "fulfilled") cleanups.push(() => result.value.close());
			}
			expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
			const rejected = results.find(result => result.status === "rejected");
			expect((rejected?.reason as { code?: string } | undefined)?.code).toBe("EADDRINUSE");
			expect(await Bun.file(`${endpoint}.bind.lock`).exists()).toBe(false);
		},
	);

	// A binder that waited for the lock and got it on a file the path no longer names must not bind: the path's
	// new file belongs to another binder, which may hold its lock. Linux: the case reads /proc to see the binder
	// open the first file.
	test.skipIf(!isLinux)(
		"a waiter whose lock file was removed and replaced does not bind while the replacement is held",
		async () => {
			const flock = libcFlock();
			const endpoint = await endpointIn();
			const lockPath = `${endpoint}.bind.lock`;
			const first = fsSync.openSync(lockPath, fsSync.constants.O_RDWR | fsSync.constants.O_CREAT, 0o600);
			expect(flock(first, LOCK_EX)).toBe(0);
			let settled: string | undefined;
			const pending = IpcServer.listen(endpoint, { framing: "lines" }, () => {}).then(
				server => {
					settled = "listening";
					cleanups.push(() => server.close());
				},
				(error: Error & { code?: string }) => {
					settled = `rejected ${error.code}`;
				},
			);
			const deadline = Date.now() + 5_000;
			while (descriptorsNaming(lockPath) < 2) {
				if (Date.now() > deadline) throw new Error("the binder never opened the lock file");
				await Bun.sleep(5);
			}
			const beforeRelease = settled;
			// The first holder lets go as a listener does: the file goes, then the lock. Another binder has made
			// the path's new file and holds its lock.
			fsSync.unlinkSync(lockPath);
			const replacement = fsSync.openSync(
				lockPath,
				fsSync.constants.O_RDWR | fsSync.constants.O_CREAT | fsSync.constants.O_EXCL,
				0o600,
			);
			expect(flock(replacement, LOCK_EX)).toBe(0);
			fsSync.closeSync(first);
			// Real time: nothing signals a bind that wrongly goes ahead, so the case gives it time to.
			await Bun.sleep(750);
			const whileReplacementHeld = settled;
			const replacementLeft = fsSync.existsSync(lockPath);
			fsSync.rmSync(lockPath, { force: true });
			fsSync.closeSync(replacement);
			await pending;
			expect({
				beforeRelease,
				whileReplacementHeld,
				replacementLeft,
				after: settled,
				lockLeft: fsSync.existsSync(lockPath),
			}).toEqual({
				beforeRelease: undefined,
				whileReplacementHeld: undefined,
				replacementLeft: true,
				after: "listening",
				lockLeft: false,
			});
		},
		30_000,
	);

	// The lock file is opened without following a symbolic link: a link there fails the bind at once, naming the
	// path, and the link and what it names stay as they are.
	test.skipIf(isWindows)(
		"a bind whose lock path is a symbolic link to a file fails and leaves both",
		async () => {
			const dir = await tempDir();
			const endpoint = ipcEndpoint(dir, "linked");
			const lockPath = `${endpoint}.bind.lock`;
			const target = path.join(dir, "real.lock");
			await fs.writeFile(target, "kept");
			await fs.symlink(target, lockPath);
			const result = await bindInChild(endpoint);
			expect(result.settled).toBe(true);
			expect(result.outcome?.code).toBe("ELOOP");
			expect(result.outcome?.message).toContain(lockPath);
			expect((await fs.lstat(lockPath)).isSymbolicLink()).toBe(true);
			expect(await fs.readFile(target, "utf8")).toBe("kept");
			expect(await fs.exists(endpoint)).toBe(false);
		},
		30_000,
	);

	test.skipIf(isWindows)(
		"a bind whose lock path is a dangling symbolic link fails and makes nothing",
		async () => {
			const dir = await tempDir();
			const endpoint = ipcEndpoint(dir, "dangling");
			const lockPath = `${endpoint}.bind.lock`;
			const target = path.join(dir, "missing.lock");
			await fs.symlink(target, lockPath);
			const result = await bindInChild(endpoint);
			expect(result.settled).toBe(true);
			expect(result.outcome?.code).toBe("ELOOP");
			expect(result.outcome?.message).toContain(lockPath);
			expect((await fs.lstat(lockPath)).isSymbolicLink()).toBe(true);
			expect(await fs.exists(target)).toBe(false);
			expect(await fs.exists(endpoint)).toBe(false);
		},
		30_000,
	);

	test.skipIf(isWindows)("ipcRemoveBindLock removes a lock file a listener left, and makes none", async () => {
		const endpoint = await endpointIn();
		const lockPath = `${endpoint}.bind.lock`;
		await fs.writeFile(lockPath, "");
		expect(await ipcRemoveBindLock(endpoint)).toBe(true);
		expect(await fs.exists(lockPath)).toBe(false);
		expect(await ipcRemoveBindLock(endpoint)).toBe(false);
		expect(await fs.exists(lockPath)).toBe(false);
	});

	// A cleanup that waited for the lock would stall its caller (a Collab listing) for as long as a live process
	// holds it, so a held lock rejects at once with EBUSY and the file stays for a later cleanup.
	test.skipIf(isWindows)(
		"ipcRemoveBindLock leaves a lock file another holder has locked, and does not wait",
		async () => {
			const endpoint = await endpointIn();
			const lockPath = `${endpoint}.bind.lock`;
			const flock = libcFlock();
			// Another open file description's lock conflicts as another process's would.
			const held = fsSync.openSync(lockPath, fsSync.constants.O_RDWR | fsSync.constants.O_CREAT, 0o600);
			let whileHeld: unknown;
			let existedWhileHeld = false;
			let pending: Promise<unknown> = Promise.resolve();
			try {
				expect(flock(held, LOCK_EX)).toBe(0);
				pending = ipcRemoveBindLock(endpoint).then(
					removed => ({ removed }),
					(error: Error & { code?: string }) => ({ code: error.code }),
				);
				// A bound, not a wait: a removal that waits for the lock is still pending after it,
				// and settles only once the holder lets go below.
				whileHeld = await Promise.race([pending, Bun.sleep(2_000).then(() => "still waiting after 2 s")]);
				existedWhileHeld = fsSync.existsSync(lockPath);
			} finally {
				fsSync.closeSync(held);
			}
			await pending;
			expect({ whileHeld, existedWhileHeld, removed: await ipcRemoveBindLock(endpoint) }).toEqual({
				whileHeld: { code: "EBUSY" },
				existedWhileHeld: true,
				removed: true,
			});
			expect(fsSync.existsSync(lockPath)).toBe(false);
		},
	);

	// Root may unlink in a directory without write permission, so the case runs as another user only.
	test.skipIf(isWindows || process.geteuid?.() === 0)(
		"ipcRemoveBindLock rejects, and does not report a removal, when the lock file stays",
		async () => {
			const dir = await tempDir();
			const endpoint = path.join(dir, "stays.sock");
			const lockPath = `${endpoint}.bind.lock`;
			await fs.writeFile(lockPath, "left");
			await fs.chmod(dir, 0o500);
			let outcome: unknown;
			try {
				outcome = await ipcRemoveBindLock(endpoint).then(
					removed => ({ removed }),
					(error: Error & { code?: string }) => ({ code: error.code }),
				);
			} finally {
				await fs.chmod(dir, 0o700);
			}
			expect({ outcome, left: await fs.readFile(lockPath, "utf8") }).toEqual({
				outcome: { code: "EACCES" },
				left: "left",
			});
		},
	);

	test.skipIf(isWindows)("a stale socket file is taken over", async () => {
		const endpoint = await endpointIn();
		await staleSocket(endpoint);
		const { accepted } = await acceptingServer(endpoint, { framing: "lines" });
		await connect(endpoint, { framing: "lines" });
		expect(await accepted).toBeInstanceOf(IpcConnection);
	});

	test("connect to a missing endpoint rejects ENOENT", async () => {
		const endpoint = await endpointIn();
		const error = await rejection(IpcConnection.connect(endpoint, { framing: "lines" }));
		expect(error.code).toBe("ENOENT");
	});

	test.skipIf(isWindows)("connect to a stale socket file rejects ECONNREFUSED", async () => {
		const endpoint = await endpointIn();
		await staleSocket(endpoint);
		const error = await rejection(IpcConnection.connect(endpoint, { framing: "lines" }));
		expect(error.code).toBe("ECONNREFUSED");
	});

	test.skipIf(isWindows)("ipcEndpoint relocates an over-long dir", async () => {
		const dir = path.join(await tempDir(), "d".repeat(120));
		const name = `long-${process.pid}`;
		const endpoint = ipcEndpoint(dir, name);
		expect(endpoint).toMatch(new RegExp(`^/tmp/omp-${process.getuid!()}/[0-9a-f]{16}\\.sock$`));
		expect(ipcEndpoint(dir, name)).toBe(endpoint);
		expect(Buffer.byteLength(endpoint)).toBeLessThan(104);
		await listen(endpoint, { framing: "lines" }, connection => {
			connection.start(
				line => connection.send(line.toUpperCase()),
				() => {},
			);
		});
		const client = await connect(endpoint, { framing: "lines" });
		const seen = record(client);
		client.send("relocated");
		await seen.until(1);
		expect(seen.events).toEqual(["RELOCATED"]);
	});

	test("small and large frames arrive in send order, within and across tasks", async () => {
		// Small frames coalesce until the end of the task while large ones may
		// be written immediately; a 4 MiB frame also overflows the socket
		// buffer so later frames queue behind its unwritten tail.
		const endpoint = await endpointIn();
		const { accepted } = await acceptingServer(endpoint, { framing: "lines" });
		const client = await connect(endpoint, { framing: "lines" });
		const peer = record(await accepted);
		const big = "b".repeat(4 * 1024 * 1024);
		const mid = "m".repeat(128 * 1024);
		client.send(big); // written directly; the unwritten tail is queued
		client.send("a"); // corked behind the queued tail
		client.send(mid); // large, but joins the open cork to keep order
		await Promise.resolve();
		client.send("c");
		await client.drained();
		await peer.until(4);
		expect(peer.events.map(line => (line.length > 8 ? `${line[0]}×${line.length}` : line))).toEqual([
			`b×${big.length}`,
			"a",
			`m×${mid.length}`,
			"c",
		]);
	});

	test("send then end() delivers everything before the peer sees close", async () => {
		const endpoint = await endpointIn();
		const { accepted } = await acceptingServer(endpoint, { framing: "lines" });
		const client = await connect(endpoint, { framing: "lines" });
		const seen = record(await accepted);
		const expected = Array.from({ length: 2000 }, (_, i) => `line-${i}-${"x".repeat(i % 97)}`);
		for (const line of expected) client.send(line);
		client.end();
		expect(client.send("after-end")).toBe(false);
		await client.drained();
		await seen.closed;
		expect(seen.events).toEqual([...expected, "<close>"]);
		expect(seen.reason).toBeNull();
	});

	test("destroy() fires onClose(null) exactly once", async () => {
		const endpoint = await endpointIn();
		const { accepted } = await acceptingServer(endpoint, { framing: "lines" });
		const client = await connect(endpoint, { framing: "lines" });
		const peer = record(await accepted);
		const seen = record(client);
		client.destroy();
		client.destroy();
		expect(client.closed).toBe(true);
		expect(client.send("dropped")).toBe(false);
		await client.drained();
		await Promise.all([seen.closed, peer.closed]);
		// Both closes travel the same ordered queue; a duplicate would have been
		// queued before the peer's close round-trip completed.
		expect(seen.closes).toBe(1);
		expect(seen.reason).toBeNull();
		expect(peer.reason).toBeNull();
	});

	test("an oversize line closes the receiver with EMSGSIZE", async () => {
		const endpoint = await endpointIn();
		const { accepted } = await acceptingServer(endpoint, { framing: "lines", maxFrameBytes: 16 });
		const client = await connect(endpoint, { framing: "lines" });
		const seen = record(await accepted);
		client.send("short");
		client.send("y".repeat(100));
		await seen.closed;
		expect(seen.events).toEqual(["short", "<close>"]);
		expect(seen.reason).toStartWith("EMSGSIZE");
	});

	test.skipIf(isWindows)("server.close() unlinks the socket file", async () => {
		const endpoint = await endpointIn();
		const server = await IpcServer.listen(endpoint, { framing: "lines" }, () => {});
		expect(server.endpoint).toBe(endpoint);
		const stat = await fs.lstat(endpoint);
		expect(stat.isSocket()).toBe(true);
		expect(stat.mode & 0o777).toBe(0o600);
		await server.close();
		await server.close();
		expect(await fs.exists(endpoint)).toBe(false);
	});

	test("an unref'd idle client does not keep the process alive", async () => {
		const endpoint = await endpointIn();
		const { accepted } = await acceptingServer(endpoint, { framing: "lines" });
		const nativeModule = path.join(import.meta.dir, "../native/index.js");
		const script = `
			const { IpcConnection } = require(${JSON.stringify(nativeModule)});
			IpcConnection.connect(${JSON.stringify(endpoint)}, { framing: "lines" }).then(connection => {
				connection.start(() => {}, () => {});
				connection.unref();
				console.log("connected");
			});
		`;
		const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "inherit" });
		// Real time is the subject here: a leaked loop ref means the child never
		// exits, so the only observable failure is the deadline expiring. One
		// deadline bounds every step, so a stall reports where it stopped.
		const deadline = Bun.sleep(10_000).then(() => "timeout" as const);
		const connection = await Promise.race([accepted, deadline]);
		if (connection === "timeout") {
			child.kill();
			throw new Error("the child never connected");
		}
		const peer = record(connection);
		const exited = await Promise.race([child.exited, deadline]);
		if (exited === "timeout") child.kill();
		expect(exited).toBe(0);
		expect(await new Response(child.stdout).text()).toContain("connected");
		expect(await Promise.race([peer.closed.then(() => "closed" as const), deadline])).toBe("closed");
		expect(peer.reason).toBeNull();
	});
});

// The relocation directory, /tmp/omp-<euid>, holds the sockets whose own paths would not fit sun_path. Every
// process of the user shares it, and the native code binds and removes a bind lock there only when it is a
// private directory of the user (open_private_dir in crates/pi-natives/src/ipc/unix.rs). These rows replace it
// with a file, a link and a directory open to others, which would fail a relocated bind of any other process of the
// user that ran meanwhile, so they run only where the run has the machine to itself and says so with
// OMP_TEST_RELOCATION_DIR_ROWS=1 (.github/sami-checks/ts.sh sets it). Each row starts by removing the directory,
// which fails when it holds anything: another process's socket or lock. A file or a link at that path is there
// only while the calls that need it run (whilePlanted), and in one row for the length of its storm; a directory
// open to others is made private by the call under test, which is what that row is for.
const relocation = `/tmp/omp-${process.geteuid?.() ?? "none"}`;

/** Removes the relocation directory, a file or a link at its path included; a directory must hold nothing. */
function clearRelocation(): void {
	const stats = fsSync.lstatSync(relocation, { throwIfNoEntry: false });
	if (stats === undefined) return;
	if (stats.isDirectory()) fsSync.rmdirSync(relocation);
	else fsSync.rmSync(relocation);
}

/** An endpoint the native code relocates into the relocation directory. */
async function relocatedEndpoint(tag: string): Promise<string> {
	const endpoint = ipcEndpoint(await tempDir(), `${tag}-${"x".repeat(120)}`);
	if (!endpoint.startsWith(`${relocation}/`)) throw new Error(`${endpoint} is not in ${relocation}`);
	return endpoint;
}

/**
 * Plants what `plant` leaves at the relocation directory's path, runs `body`, and clears the path again as soon
 * as it returns, whether it returned or threw. While it is there, a relocated bind or removal of any other
 * process of this user fails, so the hold is no longer than the calls that need it: the two calls of a row
 * here, and the whole storm in the one row that storms a link.
 */
async function whilePlanted<T>(plant: () => void, body: () => Promise<T>): Promise<T> {
	clearRelocation();
	plant();
	try {
		return await body();
	} finally {
		clearRelocation();
	}
}

/** "listening" (the server is closed again), the value a call returned, or the code it rejected with. */
async function outcome(promise: Promise<unknown>): Promise<unknown> {
	try {
		const value = await promise;
		if (value instanceof IpcServer) {
			await value.close();
			return "listening";
		}
		return { value };
	} catch (error) {
		return { code: error instanceof Error && "code" in error ? String(error.code) : "none" };
	}
}

interface Storm {
	listening: number;
	codes: Record<string, number>;
	/** Up to three messages of rejections other than EADDRINUSE. */
	samples: string[];
	removals: Record<string, number>;
	/** A bind after the storm, while its listener still listens. */
	liveAfter: unknown;
	/** One line for each child that did not exit 0: its code and the first lines of its standard error. */
	childFailures: string[];
	lockLeft: boolean;
}

/**
 * `processes` processes, each with `each` binds and `removers` bind-lock removals of `endpoint`, all started at
 * once: they race on making the relocation directory and on the bind lock.
 */
async function storm(endpoint: string, processes: number, each: number, removers: number): Promise<Storm> {
	const dir = await tempDir();
	const native = path.join(import.meta.dir, "../native/index.js");
	const script = path.join(dir, "child.mjs");
	await fs.writeFile(
		script,
		`import { IpcServer, ipcRemoveBindLock } from ${JSON.stringify(native)};
import * as fs from "node:fs";
const dir = ${JSON.stringify(dir)};
const me = process.argv[2];
fs.writeFileSync(dir + "/ready-" + me, "");
while (!fs.existsSync(dir + "/go")) await Bun.sleep(1);
const binds = Array.from({ length: ${each} }, () => IpcServer.listen(${JSON.stringify(endpoint)}, { framing: "lines" }, () => {}));
const removes = Array.from({ length: ${removers} }, () => ipcRemoveBindLock(${JSON.stringify(endpoint)}));
// Both batches get their handlers now: awaiting the binds first leaves each rejected removal unhandled until
// then, and an unhandled rejection ends the child, which the row would not see.
const [bound, removed] = await Promise.all([Promise.allSettled(binds), Promise.allSettled(removes)]);
const codes = {};
const removals = {};
const samples = [];
let listening = 0;
for (const x of bound) {
	if (x.status === "fulfilled") {
		listening++;
		continue;
	}
	const code = String(x.reason?.code ?? "none");
	codes[code] = (codes[code] ?? 0) + 1;
	if (code !== "EADDRINUSE" && samples.length < 2) samples.push(String(x.reason?.message));
}
for (const x of removed) {
	const key = x.status === "fulfilled" ? String(x.value) : String(x.reason?.code ?? "none");
	removals[key] = (removals[key] ?? 0) + 1;
}
fs.writeFileSync(dir + "/result-" + me + ".tmp", JSON.stringify({ listening, codes, samples, removals }));
fs.renameSync(dir + "/result-" + me + ".tmp", dir + "/result-" + me);
while (!fs.existsSync(dir + "/done")) await Bun.sleep(5);
for (const x of bound) if (x.status === "fulfilled") await x.value.close();
`,
	);
	const children = Array.from({ length: processes }, (_, i) =>
		Bun.spawn([process.execPath, script, String(i)], { stdout: "pipe", stderr: "pipe", cwd: dir }),
	);
	// The processes share no event with this one or each other, so each side polls for the other's file.
	const deadline = Date.now() + 90_000;
	const arrival = async (file: string, what: string) => {
		while (!fsSync.existsSync(path.join(dir, file))) {
			if (Date.now() > deadline) throw new Error(what);
			await Bun.sleep(5);
		}
	};
	const total: Storm = {
		listening: 0,
		codes: {},
		samples: [],
		removals: {},
		liveAfter: undefined,
		childFailures: [],
		lockLeft: false,
	};
	try {
		for (let i = 0; i < processes; i++) await arrival(`ready-${i}`, `child ${i} never got ready`);
		await fs.writeFile(path.join(dir, "go"), "");
		for (let i = 0; i < processes; i++) {
			await arrival(`result-${i}`, `no result from child ${i}`);
			const result = JSON.parse(await fs.readFile(path.join(dir, `result-${i}`), "utf8"));
			total.listening += result.listening;
			for (const [key, count] of Object.entries(result.codes as Record<string, number>)) {
				total.codes[key] = (total.codes[key] ?? 0) + count;
			}
			for (const [key, count] of Object.entries(result.removals as Record<string, number>)) {
				total.removals[key] = (total.removals[key] ?? 0) + count;
			}
			total.samples.push(...result.samples);
		}
		total.liveAfter = await outcome(IpcServer.listen(endpoint, { framing: "lines" }, () => {}));
	} finally {
		await fs.writeFile(path.join(dir, "done"), "");
		// A child that dies takes its binds and removals with it, so a row that reads only what the children
		// reported can pass on a storm that never happened: every exit status is in the result.
		for (const child of children) {
			const code = await child.exited;
			if (code === 0) continue;
			const why = (await new Response(child.stderr).text()).trim().split("\n").slice(0, 2).join(" ");
			total.childFailures.push(`exit=${code} ${why}`);
		}
	}
	total.samples = total.samples.slice(0, 3);
	total.lockLeft = fsSync.existsSync(`${endpoint}.bind.lock`);
	return total;
}

describe.skipIf(isWindows || process.env.OMP_TEST_RELOCATION_DIR_ROWS !== "1")("the relocation directory", () => {
	afterAll(clearRelocation);

	test("control: a removal in a private relocation directory removes a lock file left there", async () => {
		clearRelocation();
		const endpoint = await relocatedEndpoint("private");
		fsSync.mkdirSync(relocation, { mode: 0o700 });
		fsSync.writeFileSync(`${endpoint}.bind.lock`, "");
		const removed = await outcome(ipcRemoveBindLock(endpoint));
		expect({ removed, left: fsSync.existsSync(`${endpoint}.bind.lock`) }).toEqual({
			removed: { value: true },
			left: false,
		});
	});

	test("a removal when it is absent returns false and does not make it", async () => {
		clearRelocation();
		const endpoint = await relocatedEndpoint("absent");
		const removed = await outcome(ipcRemoveBindLock(endpoint));
		expect({ removed, made: fsSync.existsSync(relocation) }).toEqual({ removed: { value: false }, made: false });
	});

	test("a removal makes one open to others private", async () => {
		clearRelocation();
		fsSync.mkdirSync(relocation, { mode: 0o755 });
		fsSync.chmodSync(relocation, 0o755);
		const endpoint = await relocatedEndpoint("open");
		const removed = await outcome(ipcRemoveBindLock(endpoint));
		const mode = (fsSync.statSync(relocation).mode & 0o777).toString(8);
		expect({ removed, mode }).toEqual({ removed: { value: false }, mode: "700" });
	});

	test("a listen and a removal refuse one that is a file, with EACCES", async () => {
		const endpoint = await relocatedEndpoint("file");
		const seen = await whilePlanted(
			() => fsSync.writeFileSync(relocation, "not a directory"),
			async () => ({
				listened: await outcome(IpcServer.listen(endpoint, { framing: "lines" }, () => {})),
				removed: await outcome(ipcRemoveBindLock(endpoint)),
				content: fsSync.readFileSync(relocation, "utf8"),
			}),
		);
		expect(seen).toEqual({
			listened: { code: "EACCES" },
			removed: { code: "EACCES" },
			content: "not a directory",
		});
	});

	test("a listen and a removal refuse one that is a link, and make or remove nothing in its target", async () => {
		const target = await tempDir();
		const endpoint = await relocatedEndpoint("link");
		const planted = path.join(target, `${path.basename(endpoint)}.bind.lock`);
		fsSync.writeFileSync(planted, "kept");
		const seen = await whilePlanted(
			() => fsSync.symlinkSync(target, relocation),
			async () => ({
				listened: await outcome(IpcServer.listen(endpoint, { framing: "lines" }, () => {})),
				removed: await outcome(ipcRemoveBindLock(endpoint)),
				target: fsSync.readdirSync(target).sort(),
			}),
		);
		expect(seen).toEqual({
			listened: { code: "EACCES" },
			removed: { code: "EACCES" },
			target: [path.basename(planted)],
		});
	});

	test("control: binds started together in several processes all refuse one that is a link", async () => {
		const target = await tempDir();
		const endpoint = await relocatedEndpoint("storm-link");
		const result = await whilePlanted(
			() => fsSync.symlinkSync(target, relocation),
			() => storm(endpoint, 4, 10, 0),
		);
		expect({
			listening: result.listening,
			codes: result.codes,
			childFailures: result.childFailures,
			target: fsSync.readdirSync(target),
		}).toEqual({
			listening: 0,
			codes: { EACCES: 40 },
			childFailures: [],
			target: [],
		});
	}, 120_000);

	test("of 6 processes x 30 binds of one endpoint, started while it is absent, one listens", async () => {
		clearRelocation();
		const result = await storm(await relocatedEndpoint("storm"), 6, 30, 0);
		expect({
			listening: result.listening,
			codes: result.codes,
			samples: result.samples,
			liveAfter: result.liveAfter,
			childFailures: result.childFailures,
			lockLeft: result.lockLeft,
			mode: (fsSync.statSync(relocation).mode & 0o777).toString(8),
		}).toEqual({
			listening: 1,
			codes: { EADDRINUSE: 179 },
			samples: [],
			liveAfter: { code: "EADDRINUSE" },
			childFailures: [],
			lockLeft: false,
			mode: "700",
		});
	}, 120_000);

	test("of 4 processes x 20 binds and 20 removals of one endpoint at once, one listens and no lock stays", async () => {
		clearRelocation();
		const result = await storm(await relocatedEndpoint("race"), 4, 20, 20);
		expect({
			listening: result.listening,
			codes: result.codes,
			samples: result.samples,
			otherRemovals: Object.keys(result.removals).filter(key => !["true", "false", "EBUSY"].includes(key)),
			removals: Object.values(result.removals).reduce((sum, count) => sum + count, 0),
			liveAfter: result.liveAfter,
			childFailures: result.childFailures,
			lockLeft: result.lockLeft,
		}).toEqual({
			listening: 1,
			codes: { EADDRINUSE: 79 },
			samples: [],
			otherRemovals: [],
			removals: 80,
			liveAfter: { code: "EADDRINUSE" },
			childFailures: [],
			lockLeft: false,
		});
	}, 120_000);
});
