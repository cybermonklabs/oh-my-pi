/**
 * The rows of `./storage-thread-recovery.test.ts` on main's own SQL store, with no storage thread: managers and store
 * calls in this process, over one `SqlSessionStorage`, as main ran them before the thread. Each row keeps the
 * thread row's schedule as far as this path has it (no worker ends here: the manager that made an entry writes it
 * itself), and its control. A row green here and red on the thread is a regression of the thread; a row red here too
 * is an older path. Only APIs main's own store had before the thread are used.
 *
 * - F1: a recreation committed, its first read of the key fails, a tail is recorded and the manager closes: the tail
 *   is stored. Control: no read fails.
 * - F2: two managers of this process; one is attached to a session main deletes, the other recreates the key; the
 *   stale one appends with no header sent before or as its first entry there; its entry never lands in the
 *   replacement, and the current manager's entry does. Control: only the current manager appends.
 * - F3: a delete removes the transcript and loses its reply and first read; a replacement creates the key; whichever
 *   manager closes first, the replacement keeps its tail and the old manager's entries stay out. Control: a delete
 *   whose reply arrived.
 * - F4: an entry recorded while a move's rename is held lands at the destination alone. Control: the rename is
 *   refused, and the entry is stored at the source.
 * - L1: main's store reads no outcome of a failed delete and keeps no record of one, so the thread's deadline and
 *   `SessionDropUnresolvedError` are not its contract. Its contract: a delete whose every statement naming the key
 *   fails in the database answers at once with the store's own error (the driver's, `PostgresError` or `MySQLError`),
 *   and a later writer of the key is not fenced; many deletes that fail leave this process's heap bounded
 *   (calibration: the same transcripts written and kept, with no delete). Control: a delete the database refuses once
 *   answers with the store's own error and keeps the transcript and its entries, or succeeds. The faults are one layer
 *   below the call the row makes, in the SQL client the store sends its statements through, as the thread fixture's
 *   are below the thread's drop.
 * - L2: with managers resident that never opened the paths, many deletes of other paths leave this process's heap
 *   bounded. Control: a manager's entries of its own path are stored through those deletes.
 * - N1: a child manager of a root main deletes with its descendants records an entry and closes: the child stays
 *   absent. Control: a key outside the exact prefix survives, and its manager's entry is stored.
 * - N2: a move A to B commits while an entry is recorded, moving the subagent tree fails, and the rollback moves B
 *   back to A while another entry is recorded: A holds the session with both entries once, B is absent, and a
 *   manager bound to the original A binding has its entry refused. Controls: with no move, that manager's entry is
 *   stored; another session takes A during the rollback, which fails, and the entries are stored at B. The same for
 *   a child main moves (control: the restore fails).
 *
 * PostgreSQL and the MySQL family, whichever `OMP_TEST_SQL_MYSQL_URL` names, each row on its own database.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	SqlSessionStorage,
	type SqlSessionStorageAdapter,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { heapStats } from "bun:jsc";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { cliDatabase } from "./sql-session-lease-fixture";

const BACKENDS: readonly { adapter: SqlSessionStorageAdapter; url: string | undefined }[] = [
	{ adapter: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ adapter: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
];

/**
 * The deadline the thread rows give a failed delete whose outcome stays unknown. Main's store waits for no read of a
 * failed delete's outcome, so with {@link DEADLINE_SLACK_MS} it bounds how soon a base delete answers.
 */
const DROP_DEADLINE_MS = 1_500;

/** How late after {@link DROP_DEADLINE_MS} a delete may still answer: a busy test pod's scheduling. */
const DEADLINE_SLACK_MS = 2_500;

/** How many deletes each window of a state row makes between two readings of the heap (after 200 deletes first). */
const MEASURED_DELETES = 3_800;

/**
 * How many more objects this process may grow by over a window of {@link MEASURED_DELETES} deletes of a row than over
 * a window of its calibration: one object per delete. A record kept per delete is at least one object in every
 * window, and the thread's records were four (L1) and fourteen (L2) per delete at 5b0ddc94. This process's heap also
 * holds the store's own caches: a collection of one drops about 5,000 strings in a single window, and a window grows
 * by 3,000 to 5,400 strings with no record kept. So each row makes two windows of each and compares the row's
 * smaller growth with the calibration's larger one; with no record kept that difference reached +1,916 (measured at
 * ffc66337 and 5b0ddc94 on PostgreSQL, MySQL and MariaDB).
 */
const EXCESS_GROWTH_BOUND = MEASURED_DELETES;

/** The bound on one step of a row that waits for a manager or a held store call. */
const STEP_BOUND_MS = 15_000;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) {
		try {
			await cleanup();
		} catch {}
	}
});

/** Steps a row holds, and what each said: as the thread fixture's `held`, in this process. */
class Steps {
	readonly log: string[] = [];
	readonly #said = new Map<string, PromiseWithResolvers<void>>();
	readonly #gates = new Map<string, PromiseWithResolvers<void>>();

	#signal(map: Map<string, PromiseWithResolvers<void>>, name: string): PromiseWithResolvers<void> {
		let found = map.get(name);
		if (!found) {
			found = Promise.withResolvers<void>();
			map.set(name, found);
		}
		return found;
	}

	say(what: string): void {
		this.log.push(what);
		this.#signal(this.#said, what).resolve();
	}

	held(what: string): Promise<void> {
		return this.#signal(this.#said, what).promise;
	}

	gate(name: string): Promise<void> {
		return this.#signal(this.#gates, name).promise;
	}

	release(name: string): void {
		this.#signal(this.#gates, name).resolve();
	}
}

/** The store calls a row may replace. */
type Patched = "readText" | "unlink" | "refresh" | "load" | "exists" | "renameNoReplace" | "deleteSessionWithArtifacts";

/** Replace `store`'s own `name` with `impl` (which gets the original), for this row only. */
function patch<K extends Patched>(
	store: SqlSessionStorage,
	name: K,
	impl: (original: SqlSessionStorage[K]) => SqlSessionStorage[K],
): void {
	const original = (store[name] as (...args: unknown[]) => unknown).bind(store) as unknown as SqlSessionStorage[K];
	Object.defineProperty(store, name, { value: impl(original), configurable: true, writable: true });
	cleanups.push(() => {
		Reflect.deleteProperty(store, name);
	});
}

/** A table no database here has: a statement sent there fails in the database, with the driver's own error. */
const FAULT_TABLE = "fixture_fault_statement_refused";

/** The store's statements a row fails: each one `fails` picks is sent as `SELECT 1 FROM FAULT_TABLE` instead. */
interface StatementFaults {
	fails?: (query: string, values: readonly unknown[]) => boolean;
}

/**
 * `executor` (the SQL client, a transaction of it, or a reserved connection) sending each statement `faults` picks as a
 * statement the database refuses: the store meets its driver's own error, one layer below the store call a row makes.
 * MySQL sends the store's statements through the client or a transaction, PostgreSQL through a reserved connection.
 */
function faulting<T extends object>(executor: T, faults: StatementFaults): T {
	return new Proxy(executor, {
		get(target, property) {
			const value: unknown = Reflect.get(target, property, target);
			if (typeof value !== "function") return value;
			if (property === "unsafe") {
				return (...args: unknown[]) =>
					typeof args[0] === "string" && faults.fails?.(args[0], Array.isArray(args[1]) ? args[1] : [])
						? value.call(target, `SELECT 1 FROM ${FAULT_TABLE}`)
						: value.apply(target, args);
			}
			if (property === "transaction" || property === "begin") {
				return (...args: unknown[]) => {
					const run = args.at(-1);
					if (typeof run !== "function") return value.apply(target, args);
					return value.apply(target, [...args.slice(0, -1), (inner: object) => run(faulting(inner, faults))]);
				};
			}
			if (property === "reserve") return async () => faulting((await value.call(target)) as object, faults);
			return value.bind(target);
		},
	});
}

/** A session's header line, as a manager writes it first. */
function header(id: string): string {
	return `${JSON.stringify({ type: "session", version: 3, id, cwd: "/recovery" })}\n`;
}

/** What the store holds at `path`, or `absent`. */
function stored(store: SqlSessionStorage, path: string): Promise<string> {
	return store.readText(path).then(
		text => text,
		(error: Error) => (error.message.includes("ENOENT") ? "absent" : `unreadable: ${error.message}`),
	);
}

/** The objects of `text`'s lines, skipping a line that is not JSON. */
function lines(text: string): Record<string, unknown>[] {
	const objects: Record<string, unknown>[] = [];
	for (const line of text.split("\n")) {
		if (!line) continue;
		try {
			const value: unknown = JSON.parse(line);
			if (typeof value === "object" && value !== null) objects.push(value as Record<string, unknown>);
		} catch {}
	}
	return objects;
}

/** The session a stored transcript's header names, or `absent` / `none`. */
function sessionOf(text: string): string {
	if (text === "absent") return "absent";
	const found = lines(text).find(line => line.type === "session");
	return typeof found?.id === "string" ? found.id : "none";
}

/** How many lines of `text` hold an entry with each of `ids`. */
function counts(text: string, ids: readonly string[]): Record<string, number> {
	const all = lines(text);
	return Object.fromEntries(ids.map(id => [id, all.filter(line => line.id === id).length]));
}

/** A user turn, as a manager records one. */
function userTurn(text: string) {
	return { role: "user" as const, content: [{ type: "text" as const, text }], timestamp: Date.now() };
}

/** `call` once it settled, its answer or refusal dropped. */
function settled(call: Promise<unknown>): Promise<void> {
	return call.then(
		() => undefined,
		() => undefined,
	);
}

/** `"answered"`, or the message the call was refused with. */
function outcome(call: Promise<unknown>): Promise<string> {
	return call.then(
		() => "answered",
		(error: Error) => error.message,
	);
}

/** This process's heap after a full collection: the thread rows' `state`, read here. */
interface HeapState {
	readonly heapSize: number;
	readonly objectCount: number;
	readonly objectTypeCounts: Readonly<Record<string, number>>;
}

/** Collect this process's garbage fully, then read its {@link HeapState}. */
function heapState(): HeapState {
	Bun.gc(true);
	const { heapSize, objectCount, objectTypeCounts } = heapStats();
	return { heapSize, objectCount, objectTypeCounts: { ...objectTypeCounts } };
}

/** The growth of `after` over `before`: heap bytes, objects, and each object type that grew most. */
function growth(before: HeapState, after: HeapState) {
	const types: [string, number][] = [];
	for (const [type, count] of Object.entries(after.objectTypeCounts)) {
		const grew = count - (before.objectTypeCounts[type] ?? 0);
		if (grew > 0) types.push([type, grew]);
	}
	types.sort(([, x], [, y]) => y - x);
	return {
		heapSize: after.heapSize - before.heapSize,
		objectCount: after.objectCount - before.objectCount,
		types: Object.fromEntries(types.slice(0, 12)),
	};
}

/** Run `work` on each of `items`, `width` at a time. */
async function inBatches<T>(items: readonly T[], width: number, work: (item: T) => Promise<unknown>): Promise<void> {
	for (let start = 0; start < items.length; start += width) {
		await Promise.all(items.slice(start, start + width).map(work));
	}
}

/** Close `manager`, reporting a refusal instead of throwing it. */
function closed(manager: SessionManager | undefined): Promise<string> {
	return manager ? outcome(manager.close()) : Promise.resolve("none");
}

/**
 * `step`'s value, or a failure naming `what` and the steps said so far when `step` does not settle within
 * {@link STEP_BOUND_MS}: a row then fails at the step that did not happen instead of at the test's timeout.
 */
async function within<T>(steps: Steps, what: string, step: Promise<T>): Promise<T> {
	const late = Promise.withResolvers<never>();
	const timer = setTimeout(() => {
		const said = steps.log.join(", ") || "none";
		late.reject(new Error(`UNKNOWN: ${what} did not happen within ${STEP_BOUND_MS} ms (steps: ${said})`));
	}, STEP_BOUND_MS);
	try {
		return await Promise.race([step, late.promise]);
	} finally {
		clearTimeout(timer);
	}
}

for (const { adapter, url } of BACKENDS) {
	describe.skipIf(!url)(`main's own store, the recovery rows' base path (${adapter})`, () => {
		/** Open the row's store; with `faults`, its SQL client sends the statements they pick as refused ones. */
		const open = async (faults?: StatementFaults) => {
			const db = await cliDatabase(adapter, url ?? "");
			cleanups.push(async () => {
				await db[Symbol.asyncDispose]();
			});
			const tmp = TempDir.createSync("@session-recovery-base-");
			cleanups.push(() => tmp.removeSync());
			// As the thread opens it: the same client options, claims on, the tables made.
			const client = new SQL(db.dsn, { max: 2, idleTimeout: 20 });
			cleanups.push(async () => {
				await client.end();
			});
			const store = await SqlSessionStorage.create({
				client: faults ? faulting(client, faults) : client,
				claims: true,
				createTable: true,
			});
			cleanups.push(async () => {
				await store.drain().catch(() => undefined);
				await store.releaseHeldClaims?.();
			});
			return { store, dir: tmp.path(), steps: new Steps() };
		};

		// F1 on main: the recreating manager writes its tail itself. Control: no read of the key fails.
		for (const unread of [true, false]) {
			it(`F1: stores a tail recorded after a recreation committed (${unread ? "the first read of the key fails" : "no read fails, control"})`, async () => {
				const { store, dir } = await open();
				const sessions = `${dir}/sessions`;
				const key = `${sessions}/recreated.jsonl`;
				await store.writeText(key, header("recreated-session"));
				await store.unlink(key);
				const manager = await SessionManager.open(key, sessions, store);
				// The first read of the key while the manager runs fails; the row's own read after the close does not.
				let armed = unread;
				let failed = false;
				patch(store, "readText", read => {
					const lost = async (...args: Parameters<typeof read>) => {
						if (armed && !failed && args[0] === key) {
							failed = true;
							throw new Error(`fixture fault: the read of ${key} was lost`);
						}
						return read(...args);
					};
					return lost as typeof read;
				});
				manager.appendMessage(userTurn("recreates the key"));
				manager.appendMessage(createAssistantMessage("the recreation's reply"));
				await manager.flush().catch(() => undefined);
				const tail = manager.appendMessage(userTurn("recorded after the recreation committed"));
				const close = await closed(manager);
				armed = false;
				const actual = await stored(store, key);
				console.log(JSON.stringify({ row: "F1 base", adapter, unread, failed, close, actual }));
				expect({ session: sessionOf(actual), entries: counts(actual, [tail]) }).toEqual({
					session: manager.getSessionId(),
					entries: { [tail]: 1 },
				});
			}, 60_000);
		}

		// F2 on main: both managers in this process. Control: only the current manager appends.
		for (const form of ["no header", "old header", "current manager only, control"] as const) {
			it(`F2: keeps a stale manager's entry out of a recreation (${form})`, async () => {
				const { store, dir } = await open();
				const sessions = `${dir}/sessions`;
				const key = `${sessions}/recreated.jsonl`;
				await store.writeText(key, header("removed-session"));
				const a = await SessionManager.open(key, sessions, store);
				const before = form === "no header" ? a.appendMessage(userTurn("A, before the delete")) : undefined;
				await a.flush().catch(() => undefined);
				await store.unlink(key);
				const b = await SessionManager.open(key, sessions, store);
				b.appendMessage(userTurn("B recreates the key"));
				b.appendMessage(createAssistantMessage("B's reply"));
				await b.flush().catch(() => undefined);
				expect(sessionOf(await stored(store, key))).toBe(b.getSessionId());
				const current = b.appendMessage(userTurn("B, after its recreation"));
				const stale = form === "current manager only, control" ? undefined : a.appendMessage(userTurn("A, stale"));
				await a.flush().catch(() => undefined);
				const closes = [await closed(b), await closed(a)];
				const actual = await stored(store, key);
				const ids = [current, ...(stale ? [stale] : []), ...(before ? [before] : [])];
				console.log(JSON.stringify({ row: "F2 base", adapter, form, closes, actual }));
				expect({ session: sessionOf(actual), entries: counts(actual, ids) }).toEqual({
					session: b.getSessionId(),
					entries: Object.fromEntries(ids.map(id => [id, id === current ? 1 : 0])),
				});
			}, 60_000);
		}

		// F3 on main: the old and the replacement manager in this process. Control: the delete's reply arrived.
		for (const { unread, oldFirst } of [
			{ unread: true, oldFirst: true },
			{ unread: true, oldFirst: false },
			{ unread: false, oldFirst: true },
		]) {
			it(`F3: keeps a replacement's tail after ${unread ? "a delete with a lost reply and outcome read" : "a delete whose reply arrived (control)"}, ${oldFirst ? "the old manager closing first" : "the replacement closing first"}`, async () => {
				const { store, dir } = await open();
				const sessions = `${dir}/sessions`;
				const key = `${sessions}/deleted.jsonl`;
				await store.writeText(key, header("old-session"));
				const old = await SessionManager.open(key, sessions, store);
				const oldEntry = old.appendMessage(userTurn("the old session's entry"));
				await old.flush().catch(() => undefined);
				// While the delete runs: its reply is lost after the store deleted, and a read of its outcome fails.
				let deleting = unread;
				patch(store, "unlink", unlink => async (target: string) => {
					await unlink(target);
					if (deleting && target === key) {
						throw new Error(`fixture fault: the reply was lost after the store deleted ${target}`);
					}
				});
				patch(store, "refresh", refresh => async (...args: Parameters<typeof refresh>) => {
					if (deleting && args[0]?.paths?.includes(key)) {
						throw new Error("fixture fault: the store could not read the dropped session back");
					}
					return refresh(...args);
				});
				await store.unlink(key).catch(() => undefined);
				deleting = false;
				expect(await stored(store, key)).toBe("absent");
				const next = await SessionManager.open(key, sessions, store);
				next.appendMessage(userTurn("the replacement's turn"));
				next.appendMessage(createAssistantMessage("the replacement's reply"));
				await next.flush().catch(() => undefined);
				const current = next.appendMessage(userTurn("the replacement's tail"));
				const oldLater = old.appendMessage(userTurn("the old session, after the delete"));
				const closes = oldFirst ? [await closed(old), await closed(next)] : [await closed(next), await closed(old)];
				const actual = await stored(store, key);
				console.log(JSON.stringify({ row: "F3 base", adapter, unread, oldFirst, closes, actual }));
				expect({ session: sessionOf(actual), entries: counts(actual, [current, oldEntry, oldLater]) }).toEqual({
					session: next.getSessionId(),
					entries: { [current]: 1, [oldEntry]: 0, [oldLater]: 0 },
				});
			}, 60_000);
		}

		// F4 on main: the manager hears of the rename and writes its entry itself. Control: the rename is refused.
		for (const moved of [true, false]) {
			it(`F4: places an entry recorded during a move where the rename left the session (${moved ? "the rename commits" : "the rename is refused, control"})`, async () => {
				const { store, dir, steps } = await open();
				const manager = SessionManager.create(dir, `${dir}/a`, store);
				manager.appendMessage(userTurn("before the move"));
				manager.appendMessage(createAssistantMessage("a reply before the move"));
				await manager.flush();
				const source = manager.getSessionFile();
				if (!source) throw new Error("UNKNOWN: the manager allocated no session file");
				const destination = path.join(`${dir}/b`, path.basename(source));
				if (!moved) await store.writeText(destination, header("unrelated-session"));
				patch(store, "renameNoReplace", rename => async (from: string, to: string) => {
					if (from !== source) return rename(from, to);
					steps.say("rename-1");
					await steps.gate("release-rename-1");
					return rename(from, to);
				});
				const moving = outcome(manager.moveTo(dir, `${dir}/b`));
				await within(steps, "the rename", steps.held("rename-1"));
				const pending = manager.appendMessage(userTurn("recorded while the rename is held"));
				steps.release("release-rename-1");
				const move = await within(steps, "the move's answer", moving);
				await manager.flush().catch(() => undefined);
				const close = await closed(manager);
				const actual = { source: await stored(store, source), destination: await stored(store, destination) };
				console.log(JSON.stringify({ row: "F4 base", adapter, moved, move, close, actual }));
				const session = manager.getSessionId();
				expect({
					source: { session: sessionOf(actual.source), entries: counts(actual.source, [pending]) },
					destination: { session: sessionOf(actual.destination), entries: counts(actual.destination, [pending]) },
				}).toEqual(
					moved
						? {
								source: { session: "absent", entries: { [pending]: 0 } },
								destination: { session, entries: { [pending]: 1 } },
							}
						: {
								source: { session, entries: { [pending]: 1 } },
								destination: { session: "unrelated-session", entries: { [pending]: 0 } },
							},
				);
			}, 60_000);
		}

		// L1 on main: main's store reads no outcome of a failed delete and keeps no record of one, so a delete whose
		// every statement naming the key fails answers at once with the store's own error, the driver's; a later writer
		// of the key is stored as any other. The fault is in the SQL client, below the store call the row makes.
		it("L1: answers a delete whose statements fail with the store's own error at once, and fences no later writer", async () => {
			const faults: StatementFaults = {};
			const { store, dir } = await open(faults);
			const sessions = `${dir}/sessions`;
			const key = `${sessions}/unresolved-drop-kept.jsonl`;
			await store.writeText(key, header("kept-session"));
			await store.drain();
			// Until the release, every statement of the store that names the key fails in the database.
			faults.fails = (_query, values) => values.includes(key);
			const started = performance.now();
			const refusal = await store.unlink(key).then(
				() => undefined,
				(error: unknown) => error,
			);
			const elapsedMs = Math.round(performance.now() - started);
			faults.fails = undefined;
			const named = refusal instanceof Error ? refusal : undefined;
			const later = await SessionManager.open(key, sessions, store);
			const tail = later.appendMessage(userTurn("recorded after the delete ended"));
			const close = await closed(later);
			const actual = await stored(store, key);
			console.log(
				JSON.stringify({
					row: "L1 base",
					adapter,
					elapsedMs,
					name: named?.name,
					message: named?.message,
					close,
					actual,
				}),
			);
			expect({
				error:
					refusal instanceof SQL.PostgresError
						? "PostgresError"
						: refusal instanceof SQL.MySQLError
							? "MySQLError"
							: named?.name,
				fault: named?.message.includes(FAULT_TABLE),
				prompt: elapsedMs <= DROP_DEADLINE_MS + DEADLINE_SLACK_MS,
				entries: counts(actual, [tail]),
			}).toEqual({
				error: adapter === "postgres" ? "PostgresError" : "MySQLError",
				fault: true,
				prompt: true,
				entries: { [tail]: 1 },
			});
		}, 60_000);

		/**
		 * Run `remove` on `${prefix}<n>.jsonl` keys: 200, then two windows of {@link MEASURED_DELETES} more, and return
		 * this process's growth over each window. Its heap holds the store and the rows' own work, so a base row compares
		 * two such measurements made in one process rather than one with a bound.
		 */
		const measureDeletes = async (dir: string, prefix: string, remove: (key: string) => Promise<unknown>) => {
			const deleting = async (from: number, to: number) => {
				const keys = Array.from({ length: to - from }, (_, i) => `${dir}/${prefix}${from + i}.jsonl`);
				await inBatches(keys, 100, remove);
			};
			await deleting(0, 200);
			const windows: ReturnType<typeof growth>[] = [];
			for (let from = 200; windows.length < 2; from += MEASURED_DELETES) {
				const before = heapState();
				await deleting(from, from + MEASURED_DELETES);
				windows.push(growth(before, heapState()));
			}
			return windows;
		};

		/** The row's smaller window growth less its calibration's larger one (see {@link EXCESS_GROWTH_BOUND}). */
		const excessGrowth = (row: { objectCount: number }[], calibration: { objectCount: number }[]): number => {
			const least = Math.min(...row.map(window => window.objectCount));
			return least - Math.max(...calibration.map(window => window.objectCount));
		};

		// L1's state on main: this process's objects grow by at most EXCESS_GROWTH_BOUND more over deletes whose every
		// statement naming the key fails than over none. A failed delete leaves its transcript, so both windows write the
		// same transcripts and keep them (the calibration, measured first in the same process), and the row then deletes
		// each with the client fault armed for its key while its delete runs.
		it("L1: keeps no state for deletes whose statements fail", async () => {
			const failing = new Set<string>();
			const { store, dir } = await open({
				fails: (_query, values) => values.some(value => typeof value === "string" && failing.has(value)),
			});
			const kept = await measureDeletes(dir, "kept-", key => store.writeText(key, header("kept-session")));
			let refused = 0;
			const failed = await measureDeletes(dir, "unresolved-drop-", async key => {
				await store.writeText(key, header("kept-session"));
				failing.add(key);
				try {
					await store.unlink(key).catch((error: Error) => {
						if (error.message.includes(FAULT_TABLE)) refused++;
					});
				} finally {
					failing.delete(key);
				}
			});
			const excess = excessGrowth(failed, kept);
			console.log(JSON.stringify({ row: "L1 base state", adapter, refused, excess, kept, failed }));
			expect({ refused, bounded: excess < EXCESS_GROWTH_BOUND, excess }).toEqual({
				refused: 200 + 2 * MEASURED_DELETES,
				bounded: true,
				excess,
			});
		}, 300_000);

		// L1's control on main: the database refuses the delete's first DELETE statement of the key once; every other
		// statement runs. The fault is in the SQL client, below the store call the row makes.
		it("L1 control: answers a delete the database refused once with the store's own error, keeping the transcript and its entries, or deletes it", async () => {
			const faults: StatementFaults = {};
			const { store, dir } = await open(faults);
			const key = `${dir}/refused-unlink.jsonl`;
			const entry = { type: "message", id: "a1000001", parentId: null, timestamp: new Date(0).toISOString() };
			const kept = `${header("refused-session")}${JSON.stringify({ ...entry, message: userTurn("an entry") })}\n`;
			await store.writeText(key, kept);
			await store.drain();
			let refused = false;
			faults.fails = (query, values) => {
				if (refused || !values.includes(key) || !/^\s*DELETE\b/i.test(query)) return false;
				refused = true;
				return true;
			};
			const started = performance.now();
			const answer = await store.unlink(key).then(
				() => ({ error: "done", message: "" }),
				(error: Error) => ({
					error:
						error instanceof SQL.PostgresError
							? "PostgresError"
							: error instanceof SQL.MySQLError
								? "MySQLError"
								: error.name,
					message: error.message,
				}),
			);
			const elapsedMs = Math.round(performance.now() - started);
			faults.fails = undefined;
			const actual = await stored(store, key);
			console.log(JSON.stringify({ row: "L1 control base", adapter, refused, elapsedMs, answer, actual }));
			const contract =
				answer.error === "done"
					? actual === "absent"
					: answer.error === (adapter === "postgres" ? "PostgresError" : "MySQLError") &&
						answer.message.includes(FAULT_TABLE) &&
						actual === kept;
			expect({ refused, contract, prompt: elapsedMs <= DROP_DEADLINE_MS + DEADLINE_SLACK_MS }).toEqual({
				refused: true,
				contract: true,
				prompt: true,
			});
		}, 60_000);

		// L2 on main: this process's objects grow by at most EXCESS_GROWTH_BOUND more over deletes with three managers
		// resident (each with its own session, never opening the deleted paths) than over the same deletes with none
		// (measured first, in the same process).
		it("L2: keeps bounded state over many deletes of paths resident managers never opened", async () => {
			const { store, dir } = await open();
			const remove = async (key: string) => {
				await store.writeText(key, header("deleted-session"));
				await store.unlink(key);
			};
			const alone = await measureDeletes(dir, "deleted-alone-", remove);
			const residents = [1, 2, 3].map(i => SessionManager.create(dir, `${dir}/resident-${i}`, store));
			for (const resident of residents) {
				resident.appendMessage(userTurn("a resident session"));
				resident.appendMessage(createAssistantMessage("a resident reply"));
				await resident.flush();
			}
			const withResidents = await measureDeletes(dir, "deleted-resident-", remove);
			console.log(JSON.stringify({ row: "L2 base state", adapter, alone, withResidents }));
			for (const manager of residents) await closed(manager);
			expect(excessGrowth(withResidents, alone)).toBeLessThan(EXCESS_GROWTH_BOUND);
		}, 300_000);

		// L2's control on main: a manager's entry of its own path, recorded before the deletes, is stored.
		it("L2 control: stores a manager's entries of its own path through many deletes of other paths", async () => {
			const { store, dir } = await open();
			const manager = SessionManager.create(dir, `${dir}/kept`, store);
			manager.appendMessage(userTurn("a kept session"));
			manager.appendMessage(createAssistantMessage("a kept reply"));
			const tail = manager.appendMessage(userTurn("recorded before the deletes"));
			const keys = Array.from({ length: 400 }, (_, i) => `${dir}/deleted-${i}.jsonl`);
			await inBatches(keys, 100, async other => {
				await store.writeText(other, header("deleted-session"));
				await store.unlink(other);
			});
			const close = await closed(manager);
			const file = manager.getSessionFile();
			const actual = file ? await stored(store, file) : "absent";
			console.log(JSON.stringify({ row: "L2 control base", adapter, close, actual }));
			expect(counts(actual, [tail])).toEqual({ [tail]: 1 });
		}, 120_000);

		// N1 on main: the child manager is live in this process and records its entry after main deleted the root
		// with its descendants. Control: a key outside the exact prefix.
		for (const inside of [true, false]) {
			it(`N1: ${inside ? "keeps a child the root's delete removed absent when its manager records more" : "keeps a key outside the root's exact prefix, and stores its manager's entry (control)"}`, async () => {
				const { store, dir } = await open();
				const sessions = `${dir}/sessions`;
				const root = `${sessions}/root.jsonl`;
				const key = inside ? `${sessions}/root/child.jsonl` : `${sessions}/rooted/child.jsonl`;
				await store.writeText(root, header("root-session"));
				const child = await SessionManager.open(key, sessions, store);
				child.appendMessage(userTurn("the child's turn"));
				child.appendMessage(createAssistantMessage("the child's reply"));
				await child.flush();
				await store.deleteSessionWithArtifacts(root);
				expect(await stored(store, root)).toBe("absent");
				const tail = child.appendMessage(userTurn("the child's tail"));
				const close = await closed(child);
				const actual = await stored(store, key);
				console.log(JSON.stringify({ row: "N1 base", adapter, inside, close, actual }));
				if (inside) {
					expect(actual).toBe("absent");
				} else {
					expect({ session: sessionOf(actual), entries: counts(actual, [tail]) }).toEqual({
						session: child.getSessionId(),
						entries: { [tail]: 1 },
					});
				}
			}, 60_000);
		}

		/** Hold each rename whose source or destination ends in `match`, as the thread fixture's `hold-renames`. */
		const holdRenames = (store: SqlSessionStorage, steps: Steps, match: string): void => {
			let count = 0;
			patch(store, "renameNoReplace", rename => async (from: string, to: string) => {
				if (!from.endsWith(match) && !to.endsWith(match)) return rename(from, to);
				const n = ++count;
				steps.say(`rename-${n}`);
				await steps.gate(`release-rename-${n}`);
				try {
					return await rename(from, to);
				} finally {
					steps.say(`rename-${n}-settled`);
				}
			});
		};

		// N2 on main: the moving manager hears of every rename and writes its entries itself. Controls: with no move,
		// the other manager's entry is stored; another session takes A while the rollback is held.
		for (const form of ["round trip", "no move, control", "rollback refused, control"] as const) {
			it(`N2: places the entries of a move that rolled back at the newest binding of the key (${form})`, async () => {
				const { store, dir, steps } = await open();
				const manager = SessionManager.create(dir, `${dir}/a`, store);
				manager.appendMessage(userTurn("before the move"));
				manager.appendMessage(createAssistantMessage("a reply before the move"));
				await within(steps, "the manager's first flush", manager.flush());
				const a = manager.getSessionFile();
				if (!a) throw new Error("UNKNOWN: the manager allocated no session file");
				const b = path.join(`${dir}/b`, path.basename(a));
				await store.writeText(`${a.slice(0, -".jsonl".length)}/child.jsonl`, header("child-session"));
				await store.writeText(`${b.slice(0, -".jsonl".length)}/child.jsonl`, header("blocking-session"));
				manager.appendMessage(userTurn("before the other manager loads"));
				await within(steps, "the manager's second flush", manager.flush());
				// Bound to the original A binding: it loads A before the move, current then.
				const taken = form === "rollback refused, control";
				const stale = taken
					? undefined
					: await within(steps, "the other manager's open", SessionManager.open(a, `${dir}/a`, store));
				let move = "no move";
				let duringMove: string | undefined;
				let duringRollback: string | undefined;
				if (form !== "no move, control") {
					holdRenames(store, steps, `/${path.basename(a)}`);
					const moving = outcome(manager.moveTo(dir, `${dir}/b`));
					await within(steps, "the rename A to B", steps.held("rename-1"));
					duringMove = manager.appendMessage(userTurn("recorded while A moves to B"));
					steps.release("release-rename-1");
					await within(steps, "the rename A to B settling", steps.held("rename-1-settled"));
					await within(steps, "the rollback B to A", steps.held("rename-2"));
					if (taken) await store.writeText(a, header("taking-session"));
					duringRollback = manager.appendMessage(userTurn("recorded while B moves back to A"));
					steps.release("release-rename-2");
					await within(steps, "the rollback settling", steps.held("rename-2-settled"));
					move = await within(steps, "the move's answer", moving);
				}
				await within(steps, "the manager's last flush", settled(manager.flush()));
				// The manager closes before the other manager appends: its close publishes its own body.
				const closes = [await closed(manager)];
				const staleEntry = stale?.appendMessage(userTurn("from the original A binding"));
				if (stale) await within(steps, "the other manager's flush", settled(stale.flush()));
				closes.push(await closed(stale));
				const actual = { a: await stored(store, a), b: await stored(store, b) };
				const pending = [duringMove, duringRollback].filter((id): id is string => id !== undefined);
				const ids = [...pending, ...(staleEntry ? [staleEntry] : [])];
				console.log(JSON.stringify({ row: "N2 base", adapter, form, move, closes, held: steps.log, actual }));
				const session = manager.getSessionId();
				// How often each pending entry and the other manager's entry may appear at a path.
				const tally = (pendingCount: number, staleCount: number): Record<string, number> =>
					Object.fromEntries([
						...pending.map(id => [id, pendingCount]),
						...(staleEntry ? [[staleEntry, staleCount]] : []),
					]);
				const expected = {
					"round trip": { a: { session, entries: tally(1, 0) }, b: { session: "absent", entries: tally(0, 0) } },
					"no move, control": {
						a: { session, entries: tally(1, 1) },
						b: { session: "absent", entries: tally(0, 0) },
					},
					"rollback refused, control": {
						a: { session: "taking-session", entries: tally(0, 0) },
						b: { session, entries: tally(1, 0) },
					},
				}[form];
				expect({
					a: { session: sessionOf(actual.a), entries: counts(actual.a, ids) },
					b: { session: sessionOf(actual.b), entries: counts(actual.b, ids) },
				}).toEqual(expected);
			}, 120_000);
		}

		// N2 for a child main moves, on main: the child's manager is live in this process. Control: another session
		// takes the child's A key while the restore is held.
		for (const taken of [false, true]) {
			it(`N2: places a child's entries after main moved its tree and restored it ${taken ? "where a failed restore left the child (control)" : "once, at the child's newest binding"}`, async () => {
				const { store, dir, steps } = await open();
				const parent = SessionManager.create(dir, `${dir}/a`, store);
				parent.appendMessage(userTurn("the parent's turn"));
				parent.appendMessage(createAssistantMessage("the parent's reply"));
				await within(steps, "the parent's flush", parent.flush());
				const root = parent.getSessionFile();
				if (!root) throw new Error("UNKNOWN: the parent allocated no session file");
				const treeA = root.slice(0, -".jsonl".length);
				const treeB = path.join(`${dir}/b`, path.basename(treeA));
				// The child's own manager makes its transcript under the parent's artifacts directory; its name starts
				// with the time it was made, so it sorts before `z-blocked.jsonl` and moves first.
				const child = SessionManager.create(dir, treeA, store);
				child.appendMessage(userTurn("the child's turn"));
				child.appendMessage(createAssistantMessage("the child's reply"));
				await within(steps, "the child's flush", child.flush());
				const childA = child.getSessionFile();
				if (!childA) throw new Error("UNKNOWN: the child allocated no session file");
				const childB = path.join(treeB, path.basename(childA));
				await store.writeText(`${treeA}/z-blocked.jsonl`, header("blocked-child-session"));
				await store.writeText(`${treeB}/z-blocked.jsonl`, header("blocking-session"));
				holdRenames(store, steps, `/${path.basename(childA)}`);
				const moving = outcome(parent.moveTo(dir, `${dir}/b`));
				await within(steps, "the child's rename A to B", steps.held("rename-1"));
				const duringMove = child.appendMessage(userTurn("recorded while main moves the child to B"));
				steps.release("release-rename-1");
				await within(steps, "the child's rename settling", steps.held("rename-1-settled"));
				await within(steps, "the child's restore B to A", steps.held("rename-2"));
				if (taken) await store.writeText(childA, header("taking-session"));
				const duringRestore = child.appendMessage(userTurn("recorded while main moves the child back"));
				steps.release("release-rename-2");
				await within(steps, "the child's restore settling", steps.held("rename-2-settled"));
				const move = await within(steps, "the move's answer", moving);
				await within(steps, "the child's last flush", settled(child.flush()));
				const closes = [await closed(child), await closed(parent)];
				const actual = { a: await stored(store, childA), b: await stored(store, childB) };
				const ids = [duringMove, duringRestore];
				console.log(
					JSON.stringify({ row: "N2 child base", adapter, taken, move, closes, held: steps.log, actual }),
				);
				const session = child.getSessionId();
				const once = { [duringMove]: 1, [duringRestore]: 1 };
				const none = { [duringMove]: 0, [duringRestore]: 0 };
				expect({
					a: { session: sessionOf(actual.a), entries: counts(actual.a, ids) },
					b: { session: sessionOf(actual.b), entries: counts(actual.b, ids) },
				}).toEqual(
					taken
						? { a: { session: "taking-session", entries: none }, b: { session, entries: once } }
						: { a: { session, entries: once }, b: { session: "absent", entries: none } },
				);
			}, 120_000);
		}
	});
}
