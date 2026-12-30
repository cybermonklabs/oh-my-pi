/**
 * A store gives back, at a signal's exit, every lease row it still holds, whoever took the lease: here a
 * short-lived claimant (as a delete, a rename or a move's destination takes one) whose `finally` a signal skips,
 * since postmortem ends the process after its cleanup callbacks. SIGTERM and SIGINT: the row is gone after exit 143
 * or 130, also when the claim has two references (a shared claim). SIGKILL, the control: nothing runs at exit, so
 * the row stays. Another cleanup callback that keeps the pass open past postmortem's 10 s base deadline (these rows
 * wait for it in real time): one that settles after 11 s under a `deadlineMs` of its own, after which the release
 * still gets its time; one that never settles, before which the release never starts, so the row stays and another
 * store takes it over only once it expired, 30 s after its last heartbeat on the database clock. An
 * `OMP_SESSION_EXCLUSIVE=1` stop, which ends the process by `process.exit` without postmortem's cleanup, gives back
 * the claims the store still holds first. A process whose parent dies by SIGKILL, which sends it no signal, ends on
 * its own and closes its connections (Linux and PostgreSQL, whose server lists them by `application_name`). Real
 * processes on PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a server; a SQLite
 * claim is an OS lock the kernel drops.
 */
import { describe, expect, it } from "bun:test";
import { dlopen, FFIType, ptr } from "bun:ffi";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openLeaseDb, POSTGRES_TRANSACTION_POOLER, ROW_LEASE_BACKENDS, transcript } from "./sql-session-lease-fixture";

const CHILD = path.join(import.meta.dir, "sql-session-lease-exit-child.ts");
/** Starts the child as these rows do; the parent-death row kills it by SIGKILL. */
const PARENT = path.join(import.meta.dir, "sql-session-lease-exit-parent.ts");
const ID = "01a1f700-0000-7000-8000-000000000001";
const EXITS = { SIGTERM: 143, SIGINT: 130, SIGKILL: 137 } as const;
/** A launcher-named session another process holds, whose open stops an `OMP_SESSION_EXCLUSIVE=1` process. */
const HELD_ELSEWHERE = "01a1f700-0000-7000-8000-000000000002";
/** The store's lease expiry (`SESSION_LEASE_EXPIRY_MS`), on the database clock. */
const LEASE_EXPIRY_MS = 30_000;
/**
 * How much earlier than the expiry a take-over's `acquired_at` may read: PostgreSQL reads `clock_timestamp()` for
 * the new row's values before it tests the old row's expiry in the same statement.
 */
const TAKE_CLOCK_SLACK_MS = 1000;
/** How long the parent-death row waits for the child's pid and `held`. */
const READY_BOUND_MS = 30_000;
/** How long the child may take to exit after its parent died: it ends as soon as its stdin ends. */
const CHILD_EXIT_BOUND_MS = 10_000;
/** One deadline after the child's output ended, by which it no longer runs and the server lists none of its connections. */
const RELEASE_BOUND_MS = 5_000;
/**
 * Every wait in the parent-death row's `try`, a database query too, ends by this long after the spawn: inside the
 * row's 60 s timeout, so the row's own teardown runs whatever stalls. The three bounds above (45 s) fit inside it.
 */
const ROW_BOUND_MS = 50_000;
const OVERDUE = Symbol("overdue");

/**
 * Process file descriptors (pidfds), through glibc's pidfd_open(2), pidfd_send_signal(2) and poll(2). A pidfd names
 * the one process that had the pid when it was opened: a signal sent through it reaches that process or none, never
 * a later process given the same pid, and it reads as ready once that process has exited.
 */
interface Pidfds {
	/** A pidfd for the process that has `pid` now; undefined when none has it. */
	open(pid: number): number | undefined;
	/** Whether the process `pidfd` names has exited: a zombie, or reaped. */
	exited(pidfd: number): boolean;
	/** Send SIGKILL to the process `pidfd` names. False when that failed while the process still runs. */
	kill(pidfd: number): boolean;
}

/**
 * Pidfds where this process can open one and signal through it: Linux 5.3 or later, glibc 2.36 or later, and no
 * filter that refuses either call (the probe opens a pidfd for this process and sends it signal 0, which checks
 * permission and delivers nothing). Undefined elsewhere; the parent-death row, which signals its processes only
 * through pidfds, then skips.
 */
function openPidfds(): Pidfds | undefined {
	if (process.platform !== "linux") return undefined;
	try {
		const libc = dlopen("libc.so.6", {
			pidfd_open: { args: [FFIType.i32, FFIType.u32], returns: FFIType.i32 },
			pidfd_send_signal: { args: [FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
			poll: { args: [FFIType.ptr, FFIType.u64, FFIType.i32], returns: FFIType.i32 },
		}).symbols;
		const own = libc.pidfd_open(process.pid, 0);
		if (own < 0) return undefined;
		const signals = libc.pidfd_send_signal(own, 0, null, 0) === 0;
		fs.closeSync(own);
		if (!signals) return undefined;
		const POLLIN = 1;
		const exited = (pidfd: number): boolean => {
			// struct pollfd: int fd; short events; short revents.
			const pollfd = new Int32Array(2);
			pollfd[0] = pidfd;
			const events = new Int16Array(pollfd.buffer, 4, 2);
			events[0] = POLLIN;
			if (libc.poll(ptr(pollfd), 1, 0) < 0) throw new Error(`poll on pidfd ${pidfd} failed`);
			return (events[1] & POLLIN) !== 0;
		};
		return {
			open: pid => {
				const pidfd = libc.pidfd_open(pid, 0);
				return pidfd < 0 ? undefined : pidfd;
			},
			exited,
			// A process that already exited cannot take the signal, and needs none.
			kill: pidfd => libc.pidfd_send_signal(pidfd, os.constants.signals.SIGKILL, null, 0) === 0 || exited(pidfd),
		};
	} catch {
		// No libc.so.6 (musl), or one without these functions (glibc before 2.36).
		return undefined;
	}
}

const PIDFDS = openPidfds();

/** The parent pid of process `pid`, from `/proc/<pid>/stat` (field 4, after the command name); undefined once gone. */
function parentPid(pid: number): number | undefined {
	let stat: string;
	try {
		stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
	} catch {
		return undefined;
	}
	return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
}

/**
 * A pidfd for the process `pid` names now, kept only when that process is a running child of `parent`: pinned first,
 * then checked, since the parent pid read after the pidfd was opened is the pinned process's if the pidfd still shows
 * it running after the read.
 */
function pinChild(pidfds: Pidfds, pid: number, parent: number): number {
	const pidfd = pidfds.open(pid);
	if (pidfd === undefined) throw new Error(`pid ${pid}: no process to pin`);
	if (parentPid(pid) !== parent || pidfds.exited(pidfd)) {
		fs.closeSync(pidfd);
		throw new Error(`pid ${pid} is not a running child of the parent ${parent}`);
	}
	return pidfd;
}

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`a store's leases at a signal's exit (${adapter})`, () => {
		const rows: { signal: keyof typeof EXITS; peer?: "long" | "hung"; shared?: boolean; name: string }[] = [
			{ signal: "SIGTERM", name: "gives back a lease no session teardown reaches on SIGTERM" },
			{ signal: "SIGINT", name: "gives back a lease no session teardown reaches on SIGINT" },
			{ signal: "SIGTERM", shared: true, name: "gives back a lease held by two references on SIGTERM" },
			{ signal: "SIGKILL", name: "keeps the row after SIGKILL, since nothing runs at exit (control)" },
			{
				signal: "SIGTERM",
				peer: "long",
				name: "gives the lease back on SIGTERM after another callback held the pass past the base deadline under its own deadlineMs",
			},
			{
				signal: "SIGTERM",
				peer: "hung",
				name: "leaves the row to expire on SIGTERM while another callback never settles, without releasing it before that callback",
			},
		];
		for (const { signal, peer, shared, name } of rows) {
			it(
				name,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const file = path.join(db.dir.path(), "sessions", `2026-11-18T00-00-00-000Z_${ID}.jsonl`);
					const child = Bun.spawn(
						[
							process.execPath,
							CHILD,
							JSON.stringify({
								dsn: db.dsn,
								table: db.table,
								leaseTable: db.leaseTable,
								sessionId: ID,
								file,
								peer,
								shared,
							}),
						],
						{ stdin: "pipe", stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(60_000) },
					);
					const stderr = new Response(child.stderr).text();
					const reader = child.stdout.getReader();
					let out = "";
					while (!out.includes("held\n")) {
						const { done, value } = await reader.read();
						if (done) throw new Error(`the child ended before it held the lease: ${await stderr}`);
						out += new TextDecoder().decode(value);
					}
					const rowsWhileHeld = (await db.leases(ID)).length;
					child.kill(signal);
					const exitCode = await child.exited;
					const rowsAfterExit = (await db.leases(ID)).length;
					const kept = signal === "SIGKILL" || peer === "hung";
					expect({ rowsWhileHeld, exitCode, rowsAfterExit }).toEqual({
						rowsWhileHeld: 1,
						exitCode: EXITS[signal],
						rowsAfterExit: kept ? 1 : 0,
					});
					if (peer !== "hung") return;
					// The row left behind expires as documented: another store is refused it while it is live, and
					// takes it over only once its heartbeat is older than the expiry, on the database clock.
					const column = async (name: string) =>
						Number((await db.sql(`SELECT ${name} FROM ${db.leaseTable} WHERE session_id = @1`, [ID]))[0]?.[name]);
					const lastHeartbeat = await column("heartbeat_at");
					const other = await db.open({ claims: true });
					const refusedWhileLive = (await other.acquireSessionClaim?.(ID, file)) === null;
					const release = await other.acquireSessionClaim?.(ID, file, { waitMs: 45_000 });
					const takenAfterMs = (await column("acquired_at")) - lastHeartbeat;
					release?.();
					await other.drain();
					expect({
						refusedWhileLive,
						taken: typeof release === "function",
						takenAfterExpiry: takenAfterMs >= LEASE_EXPIRY_MS - TAKE_CLOCK_SLACK_MS,
					}).toEqual({ refusedWhileLive: true, taken: true, takenAfterExpiry: true });
				},
				120_000,
			);
		}

		it("gives back a lease it still holds when an exclusive stop ends the process", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const file = path.join(db.dir.path(), "sessions", `2026-11-18T00-00-00-000Z_${ID}.jsonl`);
			const heldFile = path.join(db.dir.path(), "sessions", `2026-11-18T00-00-00-000Z_${HELD_ELSEWHERE}.jsonl`);
			// The other process: a store of this test that holds the launcher-named session.
			const holder = await db.open({ claims: true });
			const releaseHeld = await holder.acquireSessionClaim?.(HELD_ELSEWHERE, heldFile);
			await holder.writeText(heldFile, transcript(HELD_ELSEWHERE, "held elsewhere", "/"));
			await holder.drain();
			const child = Bun.spawn(
				[
					process.execPath,
					CHILD,
					JSON.stringify({
						dsn: db.dsn,
						table: db.table,
						leaseTable: db.leaseTable,
						sessionId: ID,
						file,
						stopOn: heldFile,
					}),
				],
				{
					env: { ...process.env, OMP_SESSION_EXCLUSIVE: "1" },
					stdin: "pipe",
					stdout: "pipe",
					stderr: "pipe",
					signal: AbortSignal.timeout(60_000),
				},
			);
			const [exitCode, stderr] = await Promise.all([
				child.exited,
				new Response(child.stderr).text(),
				new Response(child.stdout).text(),
			]);
			const rowsAfterExit = (await db.leases(ID)).length;
			const heldRows = (await db.leases(HELD_ELSEWHERE)).length;
			releaseHeld?.();
			await holder.drain();
			expect({
				exitCode,
				stopped: stderr.includes(`Session ${HELD_ELSEWHERE} stops (open-elsewhere)`),
				rowsAfterExit,
				heldRows,
			}).toEqual({ exitCode: 1, stopped: true, rowsAfterExit: 0, heldRows: 1 });
		}, 60_000);

		// Direct connection only: it counts the child's own server connections by their `application_name`, which a
		// transaction pooler neither passes on nor keeps. Only where this process can open pidfds: the row signals the
		// child only through one, which reaches that process alone.
		it.skipIf(adapter !== "postgres" || POSTGRES_TRANSACTION_POOLER || PIDFDS === undefined)(
			"ends and closes its connections when the process that started it dies by SIGKILL",
			async () => {
				const pidfds = PIDFDS;
				if (pidfds === undefined) throw new Error("no pidfds here: the row skips");
				await using db = await openLeaseDb(adapter, url ?? "");
				const file = path.join(db.dir.path(), "sessions", `2026-11-18T00-00-00-000Z_${ID}.jsonl`);
				// The child's connections carry this name, so the server's own list counts them.
				const applicationName = `lease_exit_${process.pid}_${Date.now().toString(36)}`;
				const dsn = new URL(db.dsn);
				dsn.searchParams.set("application_name", applicationName);
				const connections = async () =>
					Number(
						(
							await db.sql("SELECT count(*) AS n FROM pg_stat_activity WHERE application_name = @1", [
								applicationName,
							])
						)[0]?.n,
					);
				// No `signal` option: Bun would kill the helper by its pid number. The row signals it only through its
				// pidfd, and the helper also ends when its stdin, which this process holds, ends.
				const parent = Bun.spawn(
					[
						process.execPath,
						PARENT,
						JSON.stringify({
							dsn: dsn.toString(),
							table: db.table,
							leaseTable: db.leaseTable,
							sessionId: ID,
							file,
						}),
					],
					{ stdin: "pipe", stdout: "pipe", stderr: "pipe" },
				);
				let parentPidfd: number | undefined;
				let childPidfd: number | undefined;
				let failed = false;
				let rowError: unknown;
				try {
					parentPidfd = pinChild(pidfds, parent.pid, process.pid);
					// Every wait below ends by ROW_BOUND_MS after the spawn, before bun's timeout, so the teardown after
					// this block runs whatever stalls. The timer is the deadline, not a wait.
					const overdue = Bun.sleep(ROW_BOUND_MS).then((): typeof OVERDUE => OVERDUE);
					const bounded = async <T>(step: Promise<T>, what: string): Promise<T> => {
						const result = await Promise.race([step, overdue]);
						if (result === OVERDUE) throw new Error(`${what}: still waiting ${ROW_BOUND_MS} ms after the spawn`);
						return result;
					};
					// The child writes to the parent's stdout and stderr, so these pipes end only when both have exited.
					const stderr = new Response(parent.stderr).text();
					const reader = parent.stdout.getReader();
					const decoder = new TextDecoder();
					let out = "";
					const notReady = Bun.sleep(READY_BOUND_MS).then(() => "not ready" as const);
					while (childPidfd === undefined || !out.includes("held\n")) {
						const chunk = await Promise.race([reader.read(), notReady]);
						if (chunk === "not ready")
							throw new Error(`no child pid and \`held\` within ${READY_BOUND_MS} ms: ${out}`);
						if (chunk.done) {
							// The child can keep stderr open after its stdout ended: its text gets the same deadline.
							const text = await Promise.race([stderr, notReady]);
							throw new Error(
								`the child ended before it held the lease: ${text === "not ready" ? "(stderr still open)" : text}`,
							);
						}
						out += decoder.decode(chunk.value, { stream: true });
						// Only a whole line names the pid: a chunk can end inside it.
						const announced = /^child ([1-9]\d*)\n/m.exec(out)?.[1];
						if (announced !== undefined && childPidfd === undefined)
							childPidfd = pinChild(pidfds, Number(announced), parent.pid);
					}
					const lease = childPidfd;
					const connectedWhileHeld = (await bounded(connections(), "the count of the child's connections")) > 0;
					if (!pidfds.kill(parentPidfd)) throw new Error("SIGKILL through the parent's pidfd failed");
					await bounded(parent.exited, "the parent's exit");
					// The end of the child's output marks its exit. The bound runs from the parent's death, and the race
					// ends as soon as the output does: the timer is the deadline, not a wait.
					const outputEnded = (async () => {
						while (!(await reader.read()).done) {}
						return true;
					})();
					const exited = await bounded(
						Promise.race([outputEnded, Bun.sleep(CHILD_EXIT_BOUND_MS).then(() => false)]),
						"the end of the child's output",
					);
					// One deadline from the child's exit: one check that ended by then saw the child no longer run (reaped,
					// or a zombie) and the server list none of its connections.
					const releaseDeadline = Date.now() + RELEASE_BOUND_MS;
					const look = async () => ({
						gone: pidfds.exited(lease),
						connectionsAfter: await bounded(connections(), "the count of the child's connections"),
						seenAt: Date.now(),
					});
					let seen = await look();
					while (exited && !(seen.gone && seen.connectionsAfter === 0) && seen.seenAt <= releaseDeadline) {
						await Bun.sleep(25);
						seen = await look();
					}
					expect({
						connectedWhileHeld,
						parentSignal: parent.signalCode,
						exited,
						gone: seen.gone,
						connectionsAfter: seen.connectionsAfter,
						seenInTime: seen.seenAt <= releaseDeadline,
					}).toEqual({
						connectedWhileHeld: true,
						parentSignal: "SIGKILL",
						exited: true,
						gone: true,
						connectionsAfter: 0,
						seenInTime: true,
					});
				} catch (error) {
					failed = true;
					rowError = error;
				}
				// Both processes only through their pidfds, never a later process given a pid. An unpinned parent ends
				// with its stdin.
				if (parentPidfd === undefined) parent.stdin.end();
				const survivors: string[] = [];
				for (const [name, pidfd] of [
					["the parent", parentPidfd],
					["the lease child", childPidfd],
				] as const) {
					if (pidfd === undefined) continue;
					if (!pidfds.kill(pidfd)) survivors.push(name);
					fs.closeSync(pidfd);
				}
				// A process the row cannot end outranks the row's own result, which stays its cause.
				if (survivors.length > 0)
					throw new Error(`SIGKILL through the pidfd failed while it still runs: ${survivors.join(", ")}`, {
						cause: rowError,
					});
				if (failed) throw rowError;
			},
			60_000,
		);
	});
}
