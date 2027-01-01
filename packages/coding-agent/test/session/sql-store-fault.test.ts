/**
 * The SQL session store's staging-only faults (INFRA-9495 `fd-omp-direct-tls`): `PI_SESSION_STORE_FAULT` names
 * `no_fence`, `session_match` or `client_time`, and takes effect only in a staging test image, a tree whose build
 * wrote the marker beside src/session/sql-store-fault.ts; anywhere else a set variable refuses, naming it. Here the
 * tree is made a test image by writing that marker for the length of a case, or of the released forms' group.
 * Against a real PostgreSQL (`OMP_TEST_SQL_POSTGRES_URL`) each fault breaks the lease in its one way, and the same
 * case without the fault is its control.
 *
 * No released form of omp has a fault path: each refuses start when the variable names any of the three faults,
 * naming it. Every form is built while this tree is a test image, so each must leave the marker out itself:
 *
 * - the compiled release binary: the fault gate compiled by `compileCodingAgent` with a release version
 *   (test/fixtures/store-fault-probe.ts; a whole `omp` compile takes minutes), and a compiled `omp` itself when
 *   `OMP_TEST_RELEASE_OMP` names one;
 * - the npm bundle: `bundleDist`, the `dist/cli.js` the published manifest's `bin` runs;
 * - a source run of the npm package: `bun pm pack` of this package and of each workspace package it depends on,
 *   `bun install`ed into an empty temporary project (other dependencies come from the registry or bun's cache), and
 *   the installed package's `src/cli.ts` run.
 *
 * Each form also starts with the variable unset, so a refusal is the gate's and not a broken build. Control: this
 * tree, the test image, starts with each fault.
 *
 * The marker lives in the source tree, which test processes running at once share (CI runs four chunks of a bucket
 * at a time). Every case that writes it or needs it absent is in this file, whose cases run one after another.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, setSystemTime } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	SessionLeaseFenceTimeoutError,
	SessionLeaseLostError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { storeFault } from "@oh-my-pi/pi-coding-agent/session/sql-store-fault";
import { TempDir } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { bundleDist } from "../../scripts/bundle-dist";
import { compileCodingAgent } from "../../scripts/compile-binary";
import {
	DB_NOW,
	type LeaseDb,
	openLeaseDb,
	rejection,
	reserveWrapped,
	STILL,
	transcript,
} from "./sql-session-lease-fixture";

const PG_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;
const VARIABLE = "PI_SESSION_STORE_FAULT";
/** The plan's three fault flags (INFRA-9495 plan, `fd-omp-direct-tls`). */
const FAULTS = ["no_fence", "session_match", "client_time"] as const;
type Fault = (typeof FAULTS)[number];
const packageDir = path.resolve(import.meta.dir, "../..");
const repoRoot = path.resolve(packageDir, "../..");
/** The marker a staging test image's build writes, at the path docs/session.md gives fd-e2e's test image. */
const MARKER = path.join(packageDir, "src/session/sql-store-fault.image");
const cliEntry = path.join(packageDir, "src/cli.ts");
const ID = "01a1f700-0000-7000-8000-0000000fa001";
/** How far the clock case moves this process's clock ahead of the database's. */
const CLIENT_AHEAD_MS = 20_000;
const RELEASE_OMP = process.env.OMP_TEST_RELEASE_OMP;
/** A build of a whole CLI bundle or binary, under a loaded runner. */
const BUILD_MS = 600_000;
/** How long after the store wrote it the append's first fence goes out in the lapse case. */
const FENCE_DELAY_MS = 40;

/** Run `run` with this tree a staging test image: the marker written beside the fault module, removed after. */
async function inTestImage<T>(run: () => Promise<T> | T): Promise<T> {
	// A marker left by another run would make every case here a test image: fail instead of reading one.
	if (fs.existsSync(MARKER)) throw new Error(`${MARKER} exists before the case wrote it`);
	fs.writeFileSync(MARKER, "a staging test image, written by sql-store-fault.test.ts\n");
	try {
		return await run();
	} finally {
		fs.rmSync(MARKER, { force: true });
	}
}

/** Run `run` with the variable set to `value`, `undefined` leaving it unset. */
async function withVariable<T>(value: string | undefined, run: () => Promise<T> | T): Promise<T> {
	const before = process.env[VARIABLE];
	if (value === undefined) delete process.env[VARIABLE];
	else process.env[VARIABLE] = value;
	try {
		return await run();
	} finally {
		if (before === undefined) delete process.env[VARIABLE];
		else process.env[VARIABLE] = before;
	}
}

/** What `storeFault()` returns, or the message it throws. */
function selected(): { fault: string | undefined } | { refused: string } {
	try {
		return { fault: storeFault() };
	} catch (error) {
		return { refused: (error as Error).message };
	}
}

/** `omp --version` from this tree's source with the variable set to `value`: its exit code and output. */
async function startCli(value: string): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	const dir = TempDir.createSync("@omp-store-fault-cli-");
	try {
		const proc = Bun.spawn([process.execPath, cliEntry, "--version"], {
			cwd: dir.path(),
			env: {
				PATH: Bun.env.PATH,
				HOME: dir.join("home"),
				TMPDIR: Bun.env.TMPDIR,
				NO_COLOR: "1",
				PI_TEST_RUNTIME: "1",
				[VARIABLE]: value,
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		return { exitCode, stdout, stderr };
	} finally {
		dir.removeSync();
	}
}

describe(`${VARIABLE} outside and inside a staging test image`, () => {
	afterEach(() => {
		expect(fs.existsSync(MARKER)).toBe(false);
	});

	it("refuses every set value outside a test image, an empty one included, naming the variable; unset selects no fault", async () => {
		expect(fs.existsSync(MARKER)).toBe(false);
		for (const value of [...FAULTS, "no_such_fault", ""]) {
			const outcome = await withVariable(value, selected);
			expect({ value, outcome }).toEqual({ value, outcome: { refused: expect.stringContaining(VARIABLE) } });
		}
		expect(await withVariable(undefined, selected)).toEqual({ fault: undefined });
	});

	it("control: in a test image the variable selects its fault, and a name that is no fault or an empty value still refuses", async () => {
		const outcomes = await inTestImage(async () => {
			const faults = [];
			for (const fault of FAULTS) faults.push(await withVariable(fault, selected));
			return {
				faults,
				misspelt: await withVariable("no_such_fault", selected),
				empty: await withVariable("", selected),
				unset: await withVariable(undefined, selected),
			};
		});
		expect(outcomes).toEqual({
			faults: FAULTS.map(fault => ({ fault })),
			misspelt: { refused: expect.stringContaining(VARIABLE) },
			empty: { refused: expect.stringContaining(VARIABLE) },
			unset: { fault: undefined },
		});
	});

	it("refuses start of a source run outside a test image for each fault and an empty value; control: the test image starts", async () => {
		for (const fault of FAULTS) {
			const refused = await startCli(fault);
			expect({ exitCode: refused.exitCode, namesIt: refused.stderr.includes(`Error: ${VARIABLE} is set`) }).toEqual({
				exitCode: 1,
				namesIt: true,
			});
			const started = await inTestImage(() => startCli(fault));
			expect({ exitCode: started.exitCode, stderr: started.stderr }).toEqual({ exitCode: 0, stderr: "" });
			expect(started.stdout).toMatch(/\d+\.\d+\.\d+/);
		}
		const empty = await startCli("");
		expect({ exitCode: empty.exitCode, namesIt: empty.stderr.includes(`Error: ${VARIABLE} is set ("")`) }).toEqual({
			exitCode: 1,
			namesIt: true,
		});
	}, 60_000);
});

describe.skipIf(!PG_URL)(`${VARIABLE} on PostgreSQL: each fault breaks the lease in its one way`, () => {
	const cleanup: Array<() => Promise<void>> = [];
	afterEach(async () => {
		for (const step of cleanup.splice(0).reverse()) await step();
		expect(fs.existsSync(MARKER)).toBe(false);
	});

	async function leaseDb(): Promise<LeaseDb> {
		const db = await openLeaseDb("postgres", PG_URL!);
		cleanup.push(() => db[Symbol.asyncDispose]());
		return db;
	}

	function sessionFile(db: LeaseDb): string {
		return path.join(db.dir.path(), "sessions", "-project-", `2026-12-29T00-00-00-000Z_${ID}.jsonl`);
	}

	/** A store of `db`, opened with `fault` in a test image, or as a release opens it with none. */
	function openStore(
		db: LeaseDb,
		fault: Fault | undefined,
		wrap?: (client: SqlSessionStorageClient) => SqlSessionStorageClient,
		lease: { expiryMs: number; heartbeatMs: number } = STILL,
	): Promise<SqlSessionStorage> {
		if (fault === undefined) return db.open({ lease, wrap });
		return inTestImage(() => withVariable(fault, () => db.open({ lease, wrap })));
	}

	it("refuses to open a store with a fault set outside a test image, naming the variable", async () => {
		const db = await leaseDb();
		const refused = await withVariable("no_fence", () => rejection(db.open({ lease: STILL })));
		expect((refused as Error).message).toContain(VARIABLE);
	});

	/**
	 * A holder claims and writes; its lease ages past expiry and another store takes the session over; then the
	 * stale holder, which no heartbeat has told, writes again. What that write did, and the stored content.
	 */
	async function staleWrite(fault: Fault | undefined) {
		const db = await leaseDb();
		const file = sessionFile(db);
		const stale = await openStore(db, fault);
		expect(await stale.acquireSessionClaim?.(ID, file)).toBeFunction();
		await stale.writeText(file, transcript(ID, "before the takeover"));
		await stale.drain();
		await db.ageLease(ID, STILL.expiryMs + 60_000);
		const taker = await db.open({ lease: STILL });
		expect(await taker.acquireSessionClaim?.(ID, file)).toBeFunction();
		const outcome = await stale.writeText(file, transcript(ID, "after the takeover")).then(
			() => "written",
			(error: unknown) => error,
		);
		return { outcome, content: (await db.row(file))?.content ?? "" };
	}

	it("no_fence: a stale holder's write commits after another store took the session over", async () => {
		const { outcome, content } = await staleWrite("no_fence");
		expect({ outcome, stored: content.includes("after the takeover") }).toEqual({ outcome: "written", stored: true });
	});

	it("control for no_fence: without the fault the stale write is refused and the row stays", async () => {
		const { outcome, content } = await staleWrite(undefined);
		expect(outcome).toBeInstanceOf(SessionLeaseLostError);
		expect({
			before: content.includes("before the takeover"),
			after: content.includes("after the takeover"),
		}).toEqual({ before: true, after: false });
	});

	/** A store claims a session and keeps its lease live; another store, with `fault`, claims it too. */
	async function claimLiveLease(fault: Fault | undefined) {
		const db = await leaseDb();
		const file = sessionFile(db);
		const holder = await db.open({ lease: STILL });
		expect(await holder.acquireSessionClaim?.(ID, file)).toBeFunction();
		const [before] = await db.leases(ID);
		const other = await openStore(db, fault);
		const taken = await other.acquireSessionClaim?.(ID, file);
		const [after] = await db.leases(ID);
		return { taken: typeof taken === "function", holderMoved: before?.holder !== after?.holder };
	}

	it("session_match: a claim takes a live lease another holder keeps", async () => {
		expect(await claimLiveLease("session_match")).toEqual({ taken: true, holderMoved: true });
	});

	it("control for session_match: without the fault the claim is refused and the holder stays", async () => {
		expect(await claimLiveLease(undefined)).toEqual({ taken: false, holderMoved: false });
	});

	/**
	 * A store, with `fault`, claims a session and reads its lease while this process's clock runs
	 * {@link CLIENT_AHEAD_MS} ahead: how far the stored heartbeat is ahead of the database clock, and where the
	 * read's `readAt` falls against database readings taken before and after.
	 */
	async function clockOfLease(fault: Fault | undefined) {
		const db = await leaseDb();
		const file = sessionFile(db);
		const store = await openStore(db, fault);
		const databaseClock = async (): Promise<bigint> => {
			const [row] = await db.sql(`SELECT ${DB_NOW.postgres}::text AS now`);
			return BigInt(String(row?.now));
		};
		const before = await databaseClock();
		setSystemTime(new Date(Date.now() + CLIENT_AHEAD_MS));
		let readAt: bigint;
		try {
			expect(await store.acquireSessionClaim?.(ID, file)).toBeFunction();
			readAt = BigInt((await store.readLease(ID))?.readAt ?? "0");
		} finally {
			setSystemTime();
		}
		const after = await databaseClock();
		const [row] = await db.sql(
			`SELECT (heartbeat_at - ${DB_NOW.postgres})::text AS ahead FROM ${db.leaseTable} WHERE session_id = @1`,
			[ID],
		);
		return { heartbeatAheadMs: Number(row?.ahead), readAt, before, after };
	}

	it(`client_time: a client clock ${CLIENT_AHEAD_MS / 1000} s ahead moves the stored heartbeat and readAt`, async () => {
		const { heartbeatAheadMs, readAt, after } = await clockOfLease("client_time");
		expect({
			heartbeatAhead: heartbeatAheadMs > CLIENT_AHEAD_MS / 2,
			readAtAhead: readAt - after > BigInt(CLIENT_AHEAD_MS / 2),
		}).toEqual({ heartbeatAhead: true, readAtAhead: true });
	});

	it("control for client_time: without the fault the heartbeat and readAt keep the database clock", async () => {
		const { heartbeatAheadMs, readAt, before, after } = await clockOfLease(undefined);
		expect({
			heartbeatNotAhead: heartbeatAheadMs <= 0,
			readAtWithin: readAt >= before && readAt <= after,
		}).toEqual({ heartbeatNotAhead: true, readAtWithin: true });
	});

	/**
	 * Another store holds a live lease of the session, and a transaction holds its lease row's lock (`FOR UPDATE`, no
	 * session lock); a store with `fault` that holds no claim writes the session meanwhile. What the write did, and
	 * the stored content.
	 */
	async function unclaimedWriteBesideLockedRow(fault: Fault | undefined) {
		const db = await leaseDb();
		const file = sessionFile(db);
		const holder = await db.open({ lease: STILL });
		expect(await holder.acquireSessionClaim?.(ID, file)).toBeFunction();
		await holder.writeText(file, transcript(ID, "the holder's"));
		await holder.drain();
		const writer = await openStore(db, fault);
		const unlock = await db.lockLeaseRow(ID);
		try {
			const outcome = await writer.writeText(file, transcript(ID, "without a claim")).then(
				() => "written",
				(error: unknown) => error,
			);
			return { outcome, content: (await db.row(file))?.content ?? "" };
		} finally {
			await unlock();
		}
	}

	// If this regresses, the fault's write without a claim waits for the lease row's lock it never took before, and
	// is refused for now where the fault let it through.
	it("session_match: a write without a claim passes another holder's live lease while a transaction holds its row locked", async () => {
		const { outcome, content } = await unclaimedWriteBesideLockedRow("session_match");
		expect({ outcome, stored: content.includes("without a claim") }).toEqual({ outcome: "written", stored: true });
	});

	it("control for session_match beside a locked row: without the fault the live lease refuses the write", async () => {
		const { outcome, content } = await unclaimedWriteBesideLockedRow(undefined);
		expect({ lost: outcome instanceof SessionLeaseLostError, stored: content.includes("without a claim") }).toEqual({
			lost: true,
			stored: false,
		});
	});

	/**
	 * A store with `fault` claims a session and writes it; its row then lapses on the lease's clock alone (this
	 * process saw the claim answered a moment ago), and the store appends a line, whose first fence goes out
	 * {@link FENCE_DELAY_MS} after the store wrote it. What the append did, and the stored content.
	 */
	async function appendAfterRowLapse(fault: Fault | undefined) {
		const db = await leaseDb();
		const file = sessionFile(db);
		let armed = false;
		const late = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
			async unsafe(query, values) {
				if (armed && query.includes(" AS held")) {
					armed = false;
					await Bun.sleep(FENCE_DELAY_MS);
				}
				return executor.unsafe(query, values);
			},
		});
		const store = await openStore(db, fault, client => ({
			options: client.options,
			unsafe: late(client).unsafe,
			transaction: callback => client.transaction(transaction => callback(late(transaction))),
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, late),
		}));
		expect(await store.acquireSessionClaim?.(ID, file)).toBeFunction();
		await store.writeText(file, transcript(ID, "before the lapse"));
		await store.drain();
		await db.ageLease(ID, STILL.expiryMs * 2);
		const line = `${JSON.stringify({ type: "custom", customType: "fault", id: "after", data: "after the lapse" })}\n`;
		armed = true;
		const outcome = await store
			.openWriter(file)
			.append(line)
			.then(
				() => "written",
				(error: unknown) => (error instanceof SessionLeaseFenceTimeoutError ? error.reason : error),
			);
		return { outcome, content: (await db.row(file))?.content ?? "", lost: store.sessionClaimLost?.(ID) };
	}

	// If this regresses, the fault's append runs again after it confirmed its claim with the clock it read before
	// the confirmation, finds the row the confirmation refreshed ahead of that clock, and refuses itself.
	it("client_time: an append whose row lapsed lands once its claim is confirmed", async () => {
		const { outcome, content, lost } = await appendAfterRowLapse("client_time");
		expect({ outcome, stored: content.includes("after the lapse"), lost }).toEqual({
			outcome: "written",
			stored: true,
			lost: false,
		});
	});

	it("control for client_time after a lapse: without the fault the append lands once its claim is confirmed", async () => {
		const { outcome, content, lost } = await appendAfterRowLapse(undefined);
		expect({ outcome, stored: content.includes("after the lapse"), lost }).toEqual({
			outcome: "written",
			stored: true,
			lost: false,
		});
	});

	/**
	 * A store with `fault` claims a session and writes it; its row then lapses on the lease's clock alone, so the
	 * store's append confirms its claim and sends its exclusive fence, which passes. The server then ends that
	 * transaction for idleness (SQLSTATE 25P03) before the append statement, and once its connection is closed the
	 * claim's holder writes a heartbeat, on this process's clock under `client_time`, before the store runs the
	 * transaction again. What the append did, how often the exclusive fence went out, the stored content, and whether
	 * the claim was lost.
	 */
	async function appendRunAgainAfterBeat(fault: Fault | undefined) {
		const db = await leaseDb();
		const file = sessionFile(db);
		let armed = false;
		let idleEnds = 0;
		let exclusiveSends = 0;
		let beatDue = false;
		const store = await openStore(db, fault, client => {
			const reserve = client.reserve?.bind(client);
			return {
				options: client.options,
				unsafe: (query, values) => client.unsafe(query, values),
				transaction: callback => client.transaction(callback),
				end: () => client.end?.() ?? Promise.resolve(),
				...(reserve && {
					async reserve() {
						const connection = await reserve();
						let ending = false;
						return {
							async unsafe(query, values) {
								if (ending) {
									ending = false;
									idleEnds++;
									beatDue = true;
									const idle = new Error("terminating connection due to idle-in-transaction timeout");
									throw Object.assign(idle, { errno: "25P03" });
								}
								const answer = await connection.unsafe(query, values);
								if (query.includes("pg_advisory_xact_lock(") && query.includes(" AS held")) {
									exclusiveSends++;
									if (armed) {
										armed = false;
										ending = true;
									}
								}
								return answer;
							},
							release: () => connection.release(),
							async close() {
								await connection.close();
								if (!beatDue) return;
								beatDue = false;
								// Past the literal the ended transaction's fence was written with, on the clock the store reads.
								await Bun.sleep(5);
								const at = fault === "client_time" ? String(Date.now()) : DB_NOW.postgres;
								await db.sql(`UPDATE ${db.leaseTable} SET heartbeat_at = ${at} WHERE session_id = @1`, [ID]);
							},
						};
					},
				}),
			};
		});
		expect(await store.acquireSessionClaim?.(ID, file)).toBeFunction();
		await store.writeText(file, transcript(ID, "before the lapse"));
		await store.drain();
		await db.ageLease(ID, STILL.expiryMs * 2);
		const line = `${JSON.stringify({ type: "custom", customType: "fault", id: "after", data: "after the beat" })}\n`;
		armed = true;
		const outcome = await store
			.openWriter(file)
			.append(line)
			.then(
				() => "written",
				(error: unknown) => (error instanceof SessionLeaseFenceTimeoutError ? error.reason : error),
			);
		return {
			outcome,
			idleEnds,
			exclusiveSends,
			stored: ((await db.row(file))?.content ?? "").includes("after the beat"),
			lost: store.sessionClaimLost?.(ID),
		};
	}

	// If this regresses, the store's own run-again after the idle end resends the fence with the clock it wrote
	// before the heartbeat, finds the row ahead of that clock after its confirmation, and refuses itself.
	it("client_time: an append the server ended for idleness after its confirmation lands once run again after a heartbeat", async () => {
		expect(await appendRunAgainAfterBeat("client_time")).toEqual({
			outcome: "written",
			idleEnds: 1,
			exclusiveSends: 2,
			stored: true,
			lost: false,
		});
	});

	it("control for client_time after an idle end: without the fault the run-again lands after the heartbeat", async () => {
		expect(await appendRunAgainAfterBeat(undefined)).toEqual({
			outcome: "written",
			idleEnds: 1,
			exclusiveSends: 2,
			stored: true,
			lost: false,
		});
	});

	/** Lease of the heartbeat rows. Their heartbeat timer never fires: the test holds it and drives one heartbeat. */
	const BEAT_LEASE = { expiryMs: 20_000, heartbeatMs: 2000 };

	/**
	 * A store with `fault` holds a claim whose heartbeat timer this test holds, so the one heartbeat the test drives
	 * is the only one. The server ends that heartbeat's transaction for idleness (SQLSTATE 25P03) before its
	 * statements reach it, {@link FENCE_DELAY_MS} after the store wrote them, and the store runs the heartbeat again.
	 * Whether a heartbeat answered after the idle end (only the run-again can), and whether the heartbeat it stored,
	 * read before that heartbeat answers the store, is not older than the clock the store reads, taken at the idle end.
	 */
	async function beatRunAgain(fault: Fault | undefined) {
		const db = await leaseDb();
		const file = sessionFile(db);
		const clock = async (): Promise<number> => {
			if (fault === "client_time") return Date.now();
			const [row] = await db.sql(`SELECT ${DB_NOW.postgres}::text AS now`);
			return Number(row?.now);
		};
		let armed = false;
		let endedAt: number | undefined;
		let stored: number | undefined;
		const store = await openStore(
			db,
			fault,
			client => {
				const reserve = client.reserve?.bind(client);
				return {
					options: client.options,
					unsafe: (query, values) => client.unsafe(query, values),
					transaction: callback => client.transaction(callback),
					end: () => client.end?.() ?? Promise.resolve(),
					...(reserve && {
						async reserve() {
							const connection = await reserve();
							return {
								async unsafe(query, values) {
									const beat = query.includes("SET heartbeat_at = ") && query.endsWith("; COMMIT");
									if (beat && armed) {
										armed = false;
										await Bun.sleep(FENCE_DELAY_MS);
										endedAt = await clock();
										const idle = new Error("terminating connection due to idle-in-transaction timeout");
										throw Object.assign(idle, { errno: "25P03" });
									}
									const answer = await connection.unsafe(query, values);
									if (beat && endedAt !== undefined && stored === undefined) {
										const [row] = await db.sql(
											`SELECT heartbeat_at::text AS at FROM ${db.leaseTable} WHERE session_id = @1`,
											[ID],
										);
										stored = Number(row?.at);
									}
									return answer;
								},
								release: () => connection.release(),
								close: () => connection.close(),
							};
						},
					}),
				};
			},
			BEAT_LEASE,
		);
		// The claim starts the store's heartbeat timer: it is taken here, and a timer that never fires stands in.
		const realSetInterval = globalThis.setInterval;
		let tick: (() => void) | undefined;
		globalThis.setInterval = ((handler: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
			if (tick === undefined && ms === BEAT_LEASE.heartbeatMs) {
				tick = () => handler();
				return realSetInterval(() => {}, 2 ** 31 - 1);
			}
			return realSetInterval(handler, ms, ...args);
		}) as unknown as typeof setInterval;
		try {
			expect(await store.acquireSessionClaim?.(ID, file)).toBeFunction();
		} finally {
			globalThis.setInterval = realSetInterval;
		}
		if (!tick) throw new Error("the claim started no heartbeat timer");
		armed = true;
		tick();
		const deadline = performance.now() + 5000;
		while (stored === undefined && performance.now() < deadline) await Bun.sleep(20);
		return {
			ranAgain: stored !== undefined,
			notOlder: stored !== undefined && endedAt !== undefined && stored >= endedAt,
		};
	}

	// If this regresses, the heartbeat's run-again after the idle end stores the client clock it wrote before the
	// idle end, and the row goes back by the time the ended run took. If the store stops running the heartbeat
	// again, no heartbeat answers after the idle end: no other heartbeat runs.
	it("client_time: a heartbeat the server ended for idleness runs again and stores the clock of its run-again", async () => {
		expect(await beatRunAgain("client_time")).toEqual({ ranAgain: true, notOlder: true });
	}, 20_000);

	it("control for client_time after a heartbeat's idle end: without the fault the run-again stores the database clock", async () => {
		expect(await beatRunAgain(undefined)).toEqual({ ranAgain: true, notOlder: true });
	}, 20_000);
});

let temp: TempDir;

/** The workspace's packages by name, from each package's own manifest. */
function workspacePackageDirs(): Map<string, string> {
	const dirs = new Map<string, string>();
	const packages = path.join(repoRoot, "packages");
	for (const entry of fs.readdirSync(packages)) {
		const manifest = path.join(packages, entry, "package.json");
		if (!fs.existsSync(manifest)) continue;
		const { name } = JSON.parse(fs.readFileSync(manifest, "utf8")) as { name?: string };
		if (name) dirs.set(name, path.dirname(manifest));
	}
	return dirs;
}

/** `bun pm pack` of the package in `dir` into `destination`, a new directory: the tarball and the manifest it holds. */
async function pack(dir: string, destination: string) {
	fs.mkdirSync(destination);
	await $`bun pm pack --ignore-scripts --quiet --destination ${destination}`.cwd(dir).quiet();
	const made = fs.readdirSync(destination).filter(name => name.endsWith(".tgz"));
	expect(made).toHaveLength(1);
	const tarball = path.join(destination, made[0] as string);
	const manifest = JSON.parse(await $`tar -xzOf ${tarball} package/package.json`.quiet().text()) as {
		name: string;
		dependencies?: Record<string, string>;
	};
	return { tarball, manifest };
}

/** Run `argv` with the variable set to `fault` (`undefined`: unset): its exit code and output. */
async function start(argv: string[], fault: string | undefined) {
	const env: Record<string, string | undefined> = {
		PATH: Bun.env.PATH,
		HOME: temp.join("home"),
		TMPDIR: Bun.env.TMPDIR,
		NO_COLOR: "1",
		PI_TEST_RUNTIME: "1",
	};
	if (fault !== undefined) env[VARIABLE] = fault;
	const proc = Bun.spawn(argv, { cwd: temp.path(), env, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { exitCode, stdout, stderr };
}

/** `argv` starts with the variable unset, and refuses start naming the variable with each fault and with an empty value. */
async function expectRefusesEachFault(argv: string[]) {
	const clean = await start(argv, undefined);
	expect({ exitCode: clean.exitCode, stderr: clean.stderr }).toEqual({ exitCode: 0, stderr: "" });
	for (const value of [...FAULTS, ""]) {
		const refused = await start(argv, value);
		expect({
			value,
			exitCode: refused.exitCode,
			namesIt: refused.stderr.includes(`Error: ${VARIABLE} is set ("${value}")`),
			stdout: refused.stdout,
		}).toEqual({ value, exitCode: 1, namesIt: true, stdout: "" });
	}
}

describe(`${VARIABLE} in omp's released forms, each built from a staging test image's tree`, () => {
	beforeAll(() => {
		// A marker left by another run would be removed by this group's cleanup: fail instead.
		if (fs.existsSync(MARKER)) throw new Error(`${MARKER} exists before this group wrote it`);
		fs.writeFileSync(MARKER, "a staging test image, written by sql-store-fault.test.ts for the released forms\n");
		temp = TempDir.createSync("@omp-store-fault-release-");
		// The workspace's dependencies, as an install's node_modules holds them, for the bundle's external imports.
		fs.symlinkSync(path.join(repoRoot, "node_modules"), temp.join("node_modules"), "dir");
	});

	afterAll(() => {
		fs.rmSync(MARKER, { force: true });
		temp?.removeSync();
	});

	it(
		"the compiled release binary refuses each fault",
		async () => {
			const probe = temp.join(process.platform === "win32" ? "probe.exe" : "probe");
			await compileCodingAgent({
				repoRoot,
				entrypoint: path.join(packageDir, "test/fixtures/store-fault-probe.ts"),
				outfile: probe,
				native: null,
				buildVersion: "0.0.0-store-fault-release",
			});
			await expectRefusesEachFault([probe]);
			if (RELEASE_OMP) await expectRefusesEachFault([RELEASE_OMP, "--version"]);
		},
		BUILD_MS,
	);

	it(
		"the npm bundle refuses each fault",
		async () => {
			const bundle = temp.join("bundle");
			await bundleDist(bundle);
			await expectRefusesEachFault([process.execPath, path.join(bundle, "cli.js"), "--version"]);
		},
		BUILD_MS,
	);

	it(
		"a source run of the npm package, installed in a temporary directory, refuses each fault, and the package holds no marker",
		async () => {
			const packed = temp.join("packed");
			fs.mkdirSync(packed);
			const { tarball, manifest } = await pack(packageDir, path.join(packed, "omp"));
			const listed = (await $`tar -tzf ${tarball}`.quiet().text()).split("\n");
			// The listing reaches the fault module's directory, so the marker's absence is read, not assumed.
			expect({
				module: listed.includes("package/src/session/sql-store-fault.ts"),
				marker: listed.includes("package/src/session/sql-store-fault.image"),
			}).toEqual({ module: true, marker: false });
			// Each workspace package the package depends on, directly or not, is packed from this tree too, as a
			// release publishes them together; the install takes it from that tarball, not a registry's release.
			const workspace = workspacePackageDirs();
			const overrides: Record<string, string> = {};
			let wanted = Object.keys(manifest.dependencies ?? {});
			while (wanted.length > 0) {
				const fresh = [...new Set(wanted)].filter(
					name => workspace.has(name) && name !== manifest.name && !(name in overrides),
				);
				const dependencies = await Promise.all(
					fresh.map(name => pack(workspace.get(name) as string, path.join(packed, name.replace(/[@/]/g, "_")))),
				);
				wanted = [];
				for (const dependency of dependencies) {
					overrides[dependency.manifest.name] = `file:${dependency.tarball}`;
					wanted.push(...Object.keys(dependency.manifest.dependencies ?? {}));
				}
			}
			expect(Object.keys(overrides).length).toBeGreaterThan(0);
			// Outside `temp`, whose node_modules link would hide a dependency the install left out.
			const project = TempDir.createSync("@omp-store-fault-install-");
			try {
				const dependencies = { [manifest.name]: `file:${tarball}` };
				fs.writeFileSync(
					project.join("package.json"),
					JSON.stringify({ name: "omp-store-fault-install", private: true, dependencies, overrides }),
				);
				await $`bun install --ignore-scripts`.cwd(project.path()).quiet();
				const lock = fs.readFileSync(project.join("bun.lock"), "utf8");
				const fromRegistry = Object.entries({ ...dependencies, ...overrides })
					.filter(([, spec]) => !lock.includes(spec.slice("file:".length)))
					.map(([name]) => name);
				expect(fromRegistry).toEqual([]);
				const installed = project.join("node_modules", manifest.name);
				expect(fs.existsSync(path.join(installed, "src/session/sql-store-fault.image"))).toBe(false);
				await expectRefusesEachFault([process.execPath, path.join(installed, "src/cli.ts"), "--version"]);
			} finally {
				project.removeSync();
			}
		},
		BUILD_MS,
	);

	it("control: this tree, the staging test image, starts with each fault", async () => {
		for (const fault of FAULTS) {
			const started = await start([process.execPath, cliEntry, "--version"], fault);
			expect({ fault, exitCode: started.exitCode, stderr: started.stderr }).toEqual({
				fault,
				exitCode: 0,
				stderr: "",
			});
		}
	}, 60_000);
});
