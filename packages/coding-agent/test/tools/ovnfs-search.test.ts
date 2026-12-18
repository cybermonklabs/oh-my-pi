import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import type { PathLike } from "node:fs";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import { FileType, type GlobMatch } from "@oh-my-pi/pi-natives";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { glob, grep } from "../../src/ovnfs/search";

function frame(value: object): Buffer {
	const body = Buffer.from(JSON.stringify(value), "utf8");
	const header = Buffer.alloc(4);
	header.writeUInt32LE(body.length, 0);
	return Buffer.concat([header, body]);
}

// One fake daemon for the file, found through a fake ovnfs command: a process
// remembers each command's daemon.
describe("ovnfs search fast path", () => {
	let root: string;
	/** The fake daemon's mount, holding one checkout. */
	let mount: string;
	/** A checkout in the mount. */
	let dir: string;
	/** The fake ovnfs command. */
	let ovnfs: string;
	/** Arguments of each run of the fake command, one line per run. */
	let calls: string;
	let server: net.Server;
	/** Frames the daemon received after the handshake. */
	let received: Record<string, unknown>[];
	/** What the daemon answers each request with; undefined holds the request. */
	let reply: Record<string, unknown> | undefined;
	let gotFrame: () => void;
	/** The client keeps its connection open; teardown closes it from this side. */
	const conns = new Set<net.Socket>();
	/** One test's dealings with the fake daemon: the writes its frames caused and the failures they met. */
	interface DaemonLedger {
		writes: Promise<void>[];
		failures: string[];
	}
	/** The running test's ledger. A write or socket failure is charged to the test whose frame caused it. */
	let ledger: DaemonLedger;
	/** Every test's ledger, so a failure that arrives after its test ended still fails the file. */
	const ledgers: DaemonLedger[] = [];

	beforeAll(async () => {
		root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pi-ovnfs-search-")));
		mount = path.join(root, "checkouts");
		dir = path.join(mount, "app");
		calls = path.join(root, "calls");
		const socket = path.join(root, "admin.sock");
		server = net.createServer(conn => {
			conns.add(conn);
			/** The test that sent this connection's latest frame. */
			let owner = ledger;
			/** Writes not yet finished; the connection closing finishes them. */
			const unfinished = new Set<() => void>();
			conn.on("error", err => owner.failures.push(`daemon socket: ${err.message}`));
			conn.on("close", () => {
				for (const finish of unfinished) finish();
			});
			const send = (what: string, value: object) => {
				const charged = owner;
				const done = Promise.withResolvers<void>();
				const finish = () => {
					unfinished.delete(finish);
					done.resolve();
				};
				unfinished.add(finish);
				charged.writes.push(done.promise);
				conn.write(frame(value), err => {
					if (err) charged.failures.push(`daemon ${what}: ${err.message}`);
					finish();
				});
			};
			let buffered = Buffer.alloc(0);
			conn.on("data", (chunk: Buffer) => {
				owner = ledger;
				buffered = Buffer.concat([buffered, chunk]);
				while (buffered.length >= 4 && buffered.length >= 4 + buffered.readUInt32LE(0)) {
					const length = buffered.readUInt32LE(0);
					const message = JSON.parse(buffered.subarray(4, 4 + length).toString("utf8"));
					buffered = buffered.subarray(4 + length);
					if (message.hello) {
						send("welcome", { welcome: { version: 5, ops: ["grep", "glob"] } });
						continue;
					}
					received.push(message);
					gotFrame();
					if (reply && "id" in message) send(`reply to request ${message.id}`, { id: message.id, ...reply });
				}
			});
		});
		const listening = Promise.withResolvers<void>();
		server.listen(socket, listening.resolve);
		await listening.promise;
		await Bun.write(path.join(dir, "a.txt"), "needle here\n");
		await Bun.write(path.join(dir, "sub", "b.txt"), "needle there\n");
		await Bun.write(path.join(root, "host", "c.txt"), "needle elsewhere\n");
		ovnfs = path.join(root, "ovnfs");
		const status = JSON.stringify({ version: 5, pid: 1, socket, mount });
		await Bun.write(ovnfs, `#!/bin/sh\necho "$@" >> '${calls}'\necho '${status}'\n`);
		await fs.chmod(ovnfs, 0o755);
	});

	beforeEach(() => {
		received = [];
		reply = undefined;
		gotFrame = () => {};
		ledger = { writes: [], failures: [] };
		ledgers.push(ledger);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await Promise.all(ledger.writes);
		expect(ledger.failures.splice(0)).toEqual([]);
	});
	afterAll(async () => {
		const closed = Promise.withResolvers<void>();
		server.close(() => closed.resolve());
		for (const conn of conns) conn.destroy();
		await closed.promise;
		await removeWithRetries(root);
		// Failures charged to a test after it ended.
		expect(ledgers.flatMap(late => late.failures)).toEqual([]);
	});

	/**
	 * Holds each search's `realpath` of the checkout `dir` until `release`, which lets every held search through in
	 * one turn. A search joins the socket's shared connection in the turn its root resolves, so searches released
	 * together have all joined before the connection's hello can reach the daemon.
	 */
	async function holdRoots() {
		const realRealpath = fs.realpath;
		const resolved = await realRealpath(dir);
		const held: (() => void)[] = [];
		let onHeld = () => {};
		const spy = vi.spyOn(fs, "realpath").mockImplementation(((target: PathLike) => {
			if (String(target) !== dir) return realRealpath(target);
			const { promise, resolve } = Promise.withResolvers<string>();
			held.push(() => resolve(resolved));
			onHeld();
			return promise;
		}) as typeof fs.realpath);
		return {
			/** True once `count` searches are held; false when `search` settles first. */
			async holding(count: number, search: Promise<unknown>): Promise<boolean> {
				const settled = search.then(
					() => false,
					() => false,
				);
				while (held.length < count) {
					const next = Promise.withResolvers<boolean>();
					onHeld = () => next.resolve(true);
					if (!(await Promise.race([next.promise, settled]))) return false;
				}
				return true;
			},
			release(): void {
				spy.mockRestore();
				for (const resolve of held.splice(0)) resolve();
			},
		};
	}

	/**
	 * Holds the next timer armed for `ms` (a search's deadline) until `fire`, so the test decides when that deadline
	 * passes relative to the socket's handshake. The search keeps its deadline's length; only when it elapses moves.
	 */
	function holdDeadline(ms: number) {
		const realSetTimeout = globalThis.setTimeout;
		let handler: (() => void) | undefined;
		const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
			callback: (...args: unknown[]) => void,
			delay?: number,
			...args: unknown[]
		) => {
			if (delay !== ms) return realSetTimeout(callback, delay, ...args);
			spy.mockRestore();
			handler = () => callback(...args);
			// A real timer that never fires, so the search's clearTimeout still has a timer to clear.
			const never = realSetTimeout(() => {}, 2 ** 31 - 1);
			never.unref();
			return never;
		}) as unknown as typeof setTimeout);
		return {
			/** True once a search armed the held deadline. */
			get held(): boolean {
				return handler !== undefined;
			},
			/** The held deadline passes now. */
			fire(): void {
				handler?.();
			},
		};
	}

	it("maps grep options and the daemon reply", async () => {
		const file = path.join(dir, "a.txt");
		reply = {
			ok: {
				matches: [{ path: "/virtual/a.txt", line: 1, text: "needle", truncated: true, count: 0, column: 3 }],
				total_matches: 1,
				files_with_matches: 1,
				files_searched: 1,
				limit_reached: false,
			},
		};
		const result = await grep({ pattern: "needle", path: file, recursive: false, exclude: [] }, null, ovnfs);
		expect(received).toEqual([
			{
				id: expect.any(Number),
				grep: { dir: await fs.realpath(file), pattern: "needle", anchored: true, hidden: true },
			},
		]);
		expect(result.matches).toEqual([{ path: file, lineNumber: 1, line: "needle", truncated: true, column: 3 }]);
		expect(result.totalMatches).toBe(1);
		expect(result.filesSearched).toBe(1);
	});

	it("maps glob replies and calls onMatch per match", async () => {
		reply = {
			ok: {
				matches: [
					{ path: "a.txt", type: "file", size: 12, mtime: 1_700_000_000_123_456_000 },
					{ path: "sub", type: "dir", size: -1, mtime: 0 },
				],
				total: 2,
				truncated: false,
			},
		};
		const seen: GlobMatch[] = [];
		const result = await glob({ pattern: "*", path: dir }, (_err, match) => seen.push(match), ovnfs);
		expect(received).toEqual([{ id: expect.any(Number), glob: { dir: await fs.realpath(dir), pattern: "*" } }]);
		const expected = [
			{ path: "a.txt", fileType: FileType.File, size: 12, mtime: Math.floor(1_700_000_000_123_456_000 / 1e6) },
			{ path: "sub", fileType: FileType.Dir },
		];
		expect(result).toEqual({ matches: expected, totalMatches: 2 });
		expect(seen).toEqual(expected);
	});

	it("sends only paths in a checkout to the daemon, asking the command once", async () => {
		reply = { ok: { matches: [], total: 0, truncated: false } };
		await glob({ pattern: "*", path: path.join(dir, "sub") }, null, ovnfs);
		const host = await glob({ pattern: "*", path: path.join(root, "host") }, null, ovnfs);
		// The mount folder lists checkouts; the daemon searches inside one.
		await glob({ pattern: "*", path: mount }, null, ovnfs);
		expect(received.map(m => m.glob)).toEqual([{ dir: path.join(dir, "sub"), pattern: "*" }]);
		expect(host.matches.map(m => m.path)).toEqual(["c.txt"]);
		expect((await fs.readFile(calls, "utf8")).trim().split("\n")).toEqual(["--json status"]);
	});

	it("searches natively without an ovnfs command", async () => {
		const result = await grep({ pattern: "needle", path: dir });
		expect(received).toEqual([]);
		expect(result.matches.map(m => m.path).sort()).toEqual(["a.txt", "sub/b.txt"]);
	});

	it("cancels the daemon's search when the caller aborts", async () => {
		const controller = new AbortController();
		const sent = Promise.withResolvers<void>();
		gotFrame = sent.resolve;
		const search = grep({ pattern: "needle", path: dir, signal: controller.signal }, null, ovnfs);
		await sent.promise;
		const cancelled = Promise.withResolvers<void>();
		gotFrame = cancelled.resolve;
		controller.abort();
		await expect(search).rejects.toMatchObject({ name: "AbortError", message: "Aborted: Signal" });
		await cancelled.promise;
		expect(received).toEqual([{ id: expect.any(Number), grep: expect.any(Object) }, { cancel: received[0]?.id }]);
	});

	it("falls back to native grep when the daemon reports an error", async () => {
		reply = { error: { code: "invalid", message: "unknown field" } };
		const result = await grep({ pattern: "needle", path: dir }, null, ovnfs);
		expect(received).toHaveLength(1);
		expect(result.matches.map(m => m.path).sort()).toEqual(["a.txt", "sub/b.txt"]);
	});

	it("enforces deadlines and cleans up a status command that does not finish", async () => {
		const statusSocket = path.join(root, "status.sock");
		const statusStarted = Promise.withResolvers<void>();
		const statusClosed = Promise.withResolvers<void>();
		const statusServer = net.createServer(conn => {
			conn.on("close", () => statusClosed.resolve());
			statusStarted.resolve();
		});
		const listening = Promise.withResolvers<void>();
		statusServer.listen(statusSocket, listening.resolve);
		await listening.promise;

		try {
			const stalledOvnfs = path.join(root, "ovnfs-stalled");
			await Bun.write(
				stalledOvnfs,
				`#!${process.execPath}\nconst net = require("node:net");\nnet.connect(${JSON.stringify(statusSocket)});\nsetInterval(() => {}, 1000);\n`,
			);
			await fs.chmod(stalledOvnfs, 0o755);

			const controller = new AbortController();
			const aborted = glob({ pattern: "*", path: dir, signal: controller.signal }, null, stalledOvnfs);
			const started = await Promise.race([
				statusStarted.promise.then(() => true),
				aborted.then(
					() => false,
					() => false,
				),
			]);
			expect(started).toBe(true);

			const timedOut = grep({ pattern: "needle", path: dir, timeoutMs: 50 }, null, stalledOvnfs);
			timedOut.catch(() => {});
			controller.abort();
			await expect(aborted).rejects.toMatchObject({ name: "AbortError", message: "Aborted: Signal" });
			await expect(timedOut).rejects.toThrow("Aborted: Timeout");
			await statusClosed.promise;
		} finally {
			const closed = Promise.withResolvers<void>();
			statusServer.close(() => closed.resolve());
			await closed.promise;
		}
	});

	it("enforces deadlines when realpath stalls during discovery or root resolution", async () => {
		const realpathOvnfs = path.join(root, "ovnfs-realpath");
		const status = JSON.stringify({
			version: 5,
			pid: 1,
			socket: path.join(root, "admin.sock"),
			mount: path.join(root, "stalled-mount", "checkouts"),
		});
		await Bun.write(realpathOvnfs, `#!/bin/sh\necho '${status}'\n`);
		await fs.chmod(realpathOvnfs, 0o755);

		const realRealpath = fs.realpath;
		const mountRealpathStarted = Promise.withResolvers<void>();
		const never = Promise.withResolvers<string>().promise;
		vi.spyOn(fs, "realpath").mockImplementation((async (target: PathLike) => {
			if (String(target) === path.join(root, "stalled-mount")) {
				mountRealpathStarted.resolve();
				return never;
			}
			if (String(target) === path.join(dir, "stalled-root")) {
				return never;
			}
			return realRealpath(target);
		}) as typeof fs.realpath);

		const controller = new AbortController();
		const discoverySearch = grep({ pattern: "needle", path: dir, signal: controller.signal }, null, realpathOvnfs);
		const started = await Promise.race([
			mountRealpathStarted.promise.then(() => true),
			discoverySearch.then(
				() => false,
				() => false,
			),
		]);
		expect(started).toBe(true);
		controller.abort();
		await expect(discoverySearch).rejects.toMatchObject({ name: "AbortError", message: "Aborted: Signal" });

		const rootSearch = grep({ pattern: "needle", path: path.join(dir, "stalled-root"), timeoutMs: 50 }, null, ovnfs);
		await expect(rootSearch).rejects.toThrow("Aborted: Timeout");
	});

	it("enforces deadlines during the socket handshake without disrupting other callers", async () => {
		const unwelcomedSocket = path.join(root, "unwelcomed.sock");
		let helloReceived = Promise.withResolvers<net.Socket>();
		const unwelcomedConns = new Set<net.Socket>();
		// The daemon's side of a connection failing (a refused read, a write to a closed socket) fails the test with
		// the step it happened in, instead of an unhandled socket error or a search waiting forever.
		let phase = "first connection's hello";
		const socketFailed = Promise.withResolvers<never>();
		socketFailed.promise.catch(() => {});
		const failSocket = (err: Error) =>
			socketFailed.reject(new Error(`daemon socket failed during the ${phase}: ${err.message}`));
		const unlessSocketFails = <T>(promise: Promise<T>) => Promise.race([promise, socketFailed.promise]);
		const send = (conn: net.Socket, value: object) =>
			conn.write(frame(value), err => {
				if (err) failSocket(err);
			});
		const unwelcomedServer = net.createServer(conn => {
			unwelcomedConns.add(conn);
			conn.on("error", failSocket);
			let buffered = Buffer.alloc(0);
			conn.on("data", (chunk: Buffer) => {
				buffered = Buffer.concat([buffered, chunk]);
				while (buffered.length >= 4 && buffered.length >= 4 + buffered.readUInt32LE(0)) {
					const length = buffered.readUInt32LE(0);
					const message = JSON.parse(buffered.subarray(4, 4 + length).toString("utf8"));
					buffered = buffered.subarray(4 + length);
					if (message.hello) {
						helloReceived.resolve(conn);
						continue;
					}
					if (reply && "id" in message) send(conn, { id: message.id, ...reply });
				}
			});
		});
		const listening = Promise.withResolvers<void>();
		unwelcomedServer.listen(unwelcomedSocket, listening.resolve);
		await listening.promise;

		try {
			const unwelcomedOvnfs = path.join(root, "ovnfs-unwelcomed");
			const status = JSON.stringify({ version: 5, pid: 1, socket: unwelcomedSocket, mount });
			await Bun.write(unwelcomedOvnfs, `#!/bin/sh\necho '${status}'\n`);
			await fs.chmod(unwelcomedOvnfs, 0o755);

			// Two callers wait on one pending connection: the first leaving (an abort) leaves the connection to the
			// second, and once the second leaves too (its deadline), the unfinished connection is closed and forgotten.
			const firstRoots = await holdRoots();
			const firstController = new AbortController();
			const firstAborted = grep(
				{ pattern: "needle", path: dir, signal: firstController.signal },
				null,
				unwelcomedOvnfs,
			);
			expect(await firstRoots.holding(1, firstAborted)).toBe(true);
			// The second caller's 50 ms deadline passes only when the test says, after the first caller has left: a
			// hello slower than 50 ms would otherwise let the second caller leave first.
			const deadline = holdDeadline(50);
			// A connection closed under the second caller sends it to native search.
			const nativeGlob = vi.spyOn(natives, "glob");
			const timedOut = glob({ pattern: "*", path: dir, timeoutMs: 50 }, null, unwelcomedOvnfs);
			let timedOutSettled = false;
			timedOut.then(
				() => {
					timedOutSettled = true;
				},
				() => {
					timedOutSettled = true;
				},
			);
			expect(deadline.held).toBe(true);
			expect(await firstRoots.holding(2, timedOut)).toBe(true);
			firstRoots.release();
			const firstConn = await unlessSocketFails(
				Promise.race([
					helloReceived.promise,
					firstAborted.then(
						() => null,
						() => null,
					),
				]),
			);
			expect(firstConn).not.toBeNull();
			const firstClosed = Promise.withResolvers<void>();
			let firstClosedSeen = false;
			firstConn!.on("close", () => {
				firstClosedSeen = true;
				firstClosed.resolve();
			});
			phase = "first caller's abort, the second still waiting";
			firstController.abort();
			await expect(firstAborted).rejects.toMatchObject({ name: "AbortError", message: "Aborted: Signal" });
			// A connection closed under the second caller hands it to the native fallback within microtasks, so one
			// macrotask later the second caller still waiting on the socket means: it has not settled, has not entered
			// native search, and the daemon has not seen its connection close.
			const turn = Promise.withResolvers<void>();
			setImmediate(turn.resolve);
			await turn.promise;
			expect(timedOutSettled).toBe(false);
			expect(nativeGlob).not.toHaveBeenCalled();
			expect(firstClosedSeen).toBe(false);
			phase = "second caller's deadline, closing the connection nobody waits on";
			deadline.fire();
			await expect(timedOut).rejects.toThrow("Aborted: Timeout");
			// The timeout ended the socket wait; native search never ran.
			expect(nativeGlob).not.toHaveBeenCalled();
			await unlessSocketFails(firstClosed.promise);

			// A later retry opens a fresh connection; one caller aborting preserves it for another waiting caller.
			// Both callers wait on the connection before its hello arrives, so the abort below leaves one waiting.
			helloReceived = Promise.withResolvers<net.Socket>();
			phase = "second connection's hello";
			const secondRoots = await holdRoots();
			const secondController = new AbortController();
			const secondAborted = grep(
				{ pattern: "needle", path: dir, signal: secondController.signal },
				null,
				unwelcomedOvnfs,
			);
			secondAborted.catch(() => {});
			const survivor = grep({ pattern: "needle", path: dir }, null, unwelcomedOvnfs);
			expect(await secondRoots.holding(2, Promise.race([secondAborted, survivor]))).toBe(true);
			secondRoots.release();

			const secondConn = await unlessSocketFails(
				Promise.race([
					helloReceived.promise,
					survivor.then(
						() => null,
						() => null,
					),
				]),
			);
			expect(secondConn).not.toBeNull();
			expect(secondConn).not.toBe(firstConn);
			phase = "second connection's abort, the survivor still waiting";
			secondController.abort();
			await expect(secondAborted).rejects.toMatchObject({ name: "AbortError", message: "Aborted: Signal" });
			reply = {
				ok: {
					matches: [{ path: "a.txt", line: 1, text: "needle here" }],
					total_matches: 1,
					files_with_matches: 1,
					files_searched: 1,
				},
			};
			phase = "welcome to the survivor";
			send(secondConn!, { welcome: { version: 5, ops: ["grep", "glob"] } });
			const result = await unlessSocketFails(survivor);
			expect(result.matches).toEqual([{ path: "a.txt", lineNumber: 1, line: "needle here" }]);
		} finally {
			const closed = Promise.withResolvers<void>();
			unwelcomedServer.close(() => closed.resolve());
			for (const conn of unwelcomedConns) conn.destroy();
			await closed.promise;
		}
	});

	it("hands native fallback only the remaining budget after a slow, unsuccessful status", async () => {
		const writeSlowFailingStatus = async (name: string) => {
			const command = path.join(root, name);
			await Bun.write(command, `#!${process.execPath}\nsetTimeout(() => process.exit(1), 400);\n`);
			await fs.chmod(command, 0o755);
			return command;
		};
		// One command per search: a failed status is believed for a while, so a
		// second search through the same command would skip the delay.
		const grepOvnfs = await writeSlowFailingStatus("ovnfs-slow-status-grep");
		const globOvnfs = await writeSlowFailingStatus("ovnfs-slow-status-glob");

		let grepTimeoutMs: number | undefined;
		const realGrep = natives.grep;
		vi.spyOn(natives, "grep").mockImplementation((options, onMatch) => {
			grepTimeoutMs = options.timeoutMs;
			return realGrep(options, onMatch);
		});
		let globTimeoutMs: number | undefined;
		const realGlob = natives.glob;
		vi.spyOn(natives, "glob").mockImplementation((options, onMatch) => {
			globTimeoutMs = options.timeoutMs;
			return realGlob(options, onMatch);
		});

		const timeoutMs = 5_000;
		const grepStarted = Date.now();
		const grepResult = await grep({ pattern: "needle", path: dir, timeoutMs }, null, grepOvnfs);
		expect(Date.now() - grepStarted).toBeLessThan(timeoutMs);
		expect(grepResult.matches.map(m => m.path).sort()).toEqual(["a.txt", "sub/b.txt"]);
		// The slow status consumed at least its 400 ms delay; the fallback may
		// spend only what is left of the budget, never a second full timeout.
		expect(grepTimeoutMs).toBeDefined();
		expect(grepTimeoutMs!).toBeGreaterThan(0);
		expect(grepTimeoutMs!).toBeLessThanOrEqual(timeoutMs - 300);

		const globStarted = Date.now();
		const globResult = await glob({ pattern: "*.txt", path: dir, timeoutMs }, null, globOvnfs);
		expect(Date.now() - globStarted).toBeLessThan(timeoutMs);
		expect(globResult.matches.map(m => m.path).sort()).toEqual(["a.txt", "sub/b.txt"]);
		expect(globTimeoutMs).toBeDefined();
		expect(globTimeoutMs!).toBeGreaterThan(0);
		expect(globTimeoutMs!).toBeLessThanOrEqual(timeoutMs - 300);
	});
});
