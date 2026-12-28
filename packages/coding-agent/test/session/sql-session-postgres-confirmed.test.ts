/**
 * Confirmed rows on a real PostgreSQL server: a receipt says that the row is committed, so a sender may drop its own
 * copy. The session runs in a process of its own (`sql-session-postgres-confirmed-process.ts`) on a store that claims
 * its sessions, as the CLI's does, and reaches the server through a proxy that holds or loses the row's COMMIT
 * (`../helpers/postgres-commit-proxy.ts`). What is committed is read on a connection of this process, past the proxy.
 *
 * Runs when `OMP_TEST_SQL_POSTGRES_URL` names a throwaway PostgreSQL database by host and port, without TLS.
 * `CONFIRMED_BARRIER_CONTROL=plain` sends the same words unconfirmed: every case must then fail.
 * `CONFIRMED_POSTGRES_TRACE=1` prints the order of events.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { startCommitProxy } from "../helpers/postgres-commit-proxy";
import { type LeaseDb, openLeaseDb, until } from "./sql-session-lease-fixture";
import type {
	RowKind,
	SessionCommand,
	SessionEvent,
	SessionProcessConfig,
} from "./sql-session-postgres-confirmed-process";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL;
const PROCESS_SCRIPT = path.join(import.meta.dir, "sql-session-postgres-confirmed-process.ts");
const TIMEOUT = 60_000;
/** How long a COMMIT is held while nothing may come: many times the round trips of a commit on this server. */
const HELD_MS = 1_000;
const TEXT = "the words of the confirmed row";
const OTHER_TEXT = "the row of another session";
const KINDS: readonly RowKind[] = ["message", "entry"];

const startedAt = performance.now();
const trace = (line: string): void => {
	if (process.env.CONFIRMED_POSTGRES_TRACE) console.log(`${(performance.now() - startedAt).toFixed(0)} ms  ${line}`);
};

type EventOf<Name extends SessionEvent["event"]> = Extract<SessionEvent, { event: Name }>;

/** The process of one session, and what it has reported since `ready`. */
class SessionProcess implements AsyncDisposable {
	readonly events: SessionEvent[] = [];
	readonly #child: Bun.Subprocess<"pipe", "pipe", "inherit">;
	readonly #taken = new Set<SessionEvent>();
	readonly #read: Promise<void>;
	#changed = Promise.withResolvers<void>();
	#ended = false;

	constructor(config: SessionProcessConfig) {
		this.#child = Bun.spawn([process.execPath, PROCESS_SCRIPT], {
			stdin: "pipe",
			stdout: "pipe",
			stderr: "inherit",
			env: {
				...process.env,
				HOME: config.cwd,
				PI_CODING_AGENT_DIR: path.join(config.cwd, "agent"),
				PI_NO_TITLE: "1",
				CONFIRMED_SESSION_CONFIG: JSON.stringify(config),
			},
		});
		this.#read = this.#readEvents();
	}

	async #readEvents(): Promise<void> {
		let unread = "";
		for await (const chunk of this.#child.stdout.pipeThrough(new TextDecoderStream())) {
			const lines = (unread + chunk).split("\n");
			unread = lines.pop()!;
			for (const line of lines) {
				trace(`session: ${line}`);
				this.events.push(JSON.parse(line) as SessionEvent);
			}
			this.#changed.resolve();
			this.#changed = Promise.withResolvers<void>();
		}
		this.#ended = true;
		this.#changed.resolve();
	}

	/** The next event called `name` that no earlier call gave. */
	async next<Name extends SessionEvent["event"]>(name: Name): Promise<EventOf<Name>> {
		for (;;) {
			const event = this.events.find(candidate => candidate.event === name && !this.#taken.has(candidate));
			if (event) {
				this.#taken.add(event);
				return event as EventOf<Name>;
			}
			if (this.#ended)
				throw new Error(`The session ended before "${name}"; it reported ${JSON.stringify(this.events)}`);
			await this.#changed.promise;
		}
	}

	names(): string[] {
		return this.events.map(({ event }) => event).filter(name => name !== "ready" && name !== "found");
	}

	run(command: SessionCommand): void {
		this.#child.stdin.write(`${JSON.stringify(command)}\n`);
		this.#child.stdin.flush();
	}

	/** Everything it reported before it died is in `events` afterwards. */
	async kill(): Promise<void> {
		this.#child.kill("SIGKILL");
		await this.#child.exited;
		await this.#read;
		trace(`the session's process ended: ${this.#child.signalCode}`);
		expect(this.#child.signalCode).toBe("SIGKILL");
	}

	/** Close the session as a quit does, with every write it owes. */
	async end(): Promise<void> {
		this.#child.stdin.end();
		expect(await this.#child.exited).toBe(0);
		await this.#read;
	}

	async [Symbol.asyncDispose](): Promise<void> {
		this.#child.kill("SIGKILL");
		await this.#child.exited;
	}
}

/** The committed rows of `file` that hold {@link TEXT}, by id. The stored session must be whole lines, each of them JSON. */
async function committed(db: LeaseDb, file: string): Promise<string[]> {
	const row = await db.row(file);
	if (!row) return [];
	expect(Buffer.byteLength(row.content)).toBe(row.byteLen);
	expect(row.content.endsWith("\n")).toBe(true);
	const entries = row.content.split("\n").flatMap(line => (line ? [JSON.parse(line) as { id: string }] : []));
	const ids = entries.filter(entry => JSON.stringify(entry).includes(TEXT)).map(entry => entry.id);
	trace(`database: ${ids.length} committed row(s) with the words`);
	return ids;
}

/** A database, the proxy in front of it, and a session process that has reported `ready`. */
async function openSession(stack: AsyncDisposableStack, { seed = true }: { seed?: boolean } = {}) {
	const db = stack.use(await openLeaseDb("postgres", URL_ENV!));
	const proxy = stack.adopt(await startCommitProxy(db.dsn), opened => opened.close());
	const start = async (options: Pick<SessionProcessConfig, "file" | "seed">) => {
		const { table, leaseTable, dir } = db;
		const config = {
			dsn: proxy.dsn,
			table,
			leaseTable,
			cwd: dir.path(),
			sessionDir: dir.join("sessions"),
			...options,
		};
		const session = stack.use(new SessionProcess(config));
		const { file, sessionId } = await session.next("ready");
		return { session, file, sessionId };
	};
	const first = await start({ seed });
	return {
		db,
		proxy,
		...first,
		/** Resume the session in a new process, once the dead one's lease has run out and the server has ended its work. */
		async restart(): Promise<SessionProcess> {
			await until(async () => (await db.connectedPorts(proxy.upstreamPorts())).length === 0);
			await db.ageLease(first.sessionId, 60_000);
			trace("restart");
			const next = await start({ file: first.file, seed: false });
			expect(next).toMatchObject({ file: first.file, sessionId: first.sessionId });
			return next.session;
		},
	};
}

describe.skipIf(!URL_ENV)("confirmed rows on a PostgreSQL server", () => {
	it.each([
		{ name: "a message", kind: "message", seed: true },
		{ name: "an entry", kind: "entry", seed: true },
		{ name: "the first message of a session", kind: "message", seed: false },
	] as const)(
		"gives $name no receipt and sends no request while its COMMIT is held",
		async ({ kind, seed }) => {
			await using stack = new AsyncDisposableStack();
			const { db, proxy, session, file } = await openSession(stack, { seed });
			const commit = proxy.onCommit(TEXT, "hold");
			session.run({ op: "send", kind, text: TEXT });
			// The commit's answer waits for the server's log, whatever the server's own default is.
			expect(await commit.met).toContain("synchronous_commit = on");
			trace("proxy: holds the COMMIT");
			await Bun.sleep(HELD_MS);
			expect(session.names()).toEqual([]);
			expect(await committed(db, file)).toEqual([]);

			trace("proxy: lets the COMMIT go");
			commit.release();
			const { entryId } = await session.next("receipt");
			expect(await committed(db, file)).toEqual([entryId]);
			if (kind === "message") {
				expect(await session.next("request")).toEqual({ event: "request", carries: true });
			}
			await session.end();
			expect(session.names()).toEqual(kind === "message" ? ["receipt", "request"] : ["receipt"]);
			expect(await committed(db, file)).toEqual([entryId]);
		},
		TIMEOUT,
	);

	it(
		"gives a message its receipt and its request while the COMMIT of another session is held",
		async () => {
			await using stack = new AsyncDisposableStack();
			const { db, proxy, session, file } = await openSession(stack);
			const commit = proxy.onCommit(OTHER_TEXT, "hold");
			session.run({ op: "beside", text: OTHER_TEXT });
			await commit.met;
			trace("proxy: holds the COMMIT of the other session");
			session.run({ op: "send", kind: "message", text: TEXT });
			const { entryId } = await withTimeout(session.next("receipt"), 10_000, "No receipt beside a held COMMIT");
			expect(await committed(db, file)).toEqual([entryId]);
			expect(await session.next("request")).toEqual({ event: "request", carries: true });
			trace("proxy: lets the COMMIT of the other session go");
			commit.release();
			await session.end();
			expect(await committed(db, file)).toEqual([entryId]);
		},
		TIMEOUT,
	);

	for (const kind of KINDS) {
		for (const cut of ["cut-before", "cut-after"] as const) {
			it(
				`gives one receipt for one row when the connection of ${kind === "entry" ? "an entry" : "a message"} is ${
					cut === "cut-before" ? "cut before the server gets the COMMIT" : "cut after the server has committed"
				}`,
				async () => {
					await using stack = new AsyncDisposableStack();
					const { db, proxy, session, file } = await openSession(stack);
					const commit = proxy.onCommit(TEXT, cut);
					session.run({ op: "send", kind, text: TEXT });
					await commit.met;
					trace(`proxy: ${cut}`);
					if (cut === "cut-after") expect(await committed(db, file)).toHaveLength(1);

					const { entryId } = await session.next("receipt");
					expect(await committed(db, file)).toEqual([entryId]);
					if (kind === "message") {
						expect(await session.next("request")).toEqual({ event: "request", carries: true });
					}
					await session.end();
					expect(session.names()).toEqual(kind === "message" ? ["receipt", "request"] : ["receipt"]);
					expect(await committed(db, file)).toEqual([entryId]);
					expect(await db.paths()).toEqual([file]);
				},
				TIMEOUT,
			);
		}

		it(
			`holds the row of ${kind === "entry" ? "an entry" : "a message"} after a kill right behind its receipt`,
			async () => {
				await using stack = new AsyncDisposableStack();
				const { db, proxy, session, file, restart } = await openSession(stack);
				// A slow server: a receipt that does not wait for it comes long before the COMMIT.
				proxy.commitDelayMs = 500;
				session.run({ op: "send", kind, text: TEXT });
				const { entryId } = await session.next("receipt");
				await session.kill();
				proxy.commitDelayMs = 0;
				expect(await committed(db, file)).toEqual([entryId]);

				const restarted = await restart();
				restarted.run({ op: "find", text: TEXT });
				expect((await restarted.next("found")).entryIds).toEqual([entryId]);
				restarted.run({ op: "confirm", entryId });
				expect((await restarted.next("receipt")).entryId).toBe(entryId);
				await restarted.end();
				expect(await committed(db, file)).toEqual([entryId]);
			},
			TIMEOUT,
		);

		for (const fault of ["hold", "hold-answer"] as const) {
			it(
				`gave ${kind === "entry" ? "an entry" : "a message"} no receipt before a kill ${
					fault === "hold" ? "ahead of its COMMIT" : "between its COMMIT and the answer"
				}, and a restart goes on from what the database holds`,
				async () => {
					await using stack = new AsyncDisposableStack();
					const { db, proxy, session, file, restart } = await openSession(stack);
					const commit = proxy.onCommit(TEXT, fault);
					session.run({ op: "send", kind, text: TEXT });
					await commit.met;
					trace(`proxy: ${fault}`);
					await session.kill();
					expect(session.names()).toEqual([]);

					const restarted = await restart();
					const left = await committed(db, file);
					expect(left).toHaveLength(fault === "hold" ? 0 : 1);
					restarted.run({ op: "find", text: TEXT });
					expect((await restarted.next("found")).entryIds).toEqual(left);
					// A sender without a receipt looks for its row, and sends again only when there is none.
					restarted.run(left[0] ? { op: "confirm", entryId: left[0] } : { op: "send", kind, text: TEXT });
					const { entryId } = await restarted.next("receipt");
					await restarted.end();
					expect(await committed(db, file)).toEqual([entryId]);
				},
				TIMEOUT,
			);
		}
	}
});
