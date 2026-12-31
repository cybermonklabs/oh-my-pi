/**
 * Two hang axes for a session store's drain, measured the way the pod stall happened.
 *
 * H1: a write this manager started that never settles. A close must end: at a deadline it names the path and reports a
 * failure. A close that waits for ever is the stall in a new place.
 * H2: a write of an unrelated session, outside this manager's subtree, that never settles. This manager's flush and
 * close must end, whatever that write does. A store-wide wait here is the 96-minute hold seen in pod
 * agent-session-01a2b507 on 2026-12-29.
 *
 * The holds are on the store's own writer (a map-backed backend, and SQL statements), not on a file whose position
 * another handle could move, so a pass means the wait ended, not that a shared position moved.
 * PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` and `OMP_TEST_SQL_MYSQL_URL` name a database; unset, those
 * cells skip, and set to a server that refuses, they read red.
 *
 * Every session here is opened on a filename that carries neither an id nor a timestamp, the shape that hides a left
 * path from a lease matcher: a probe written on the default name can pass because the name alone groups the files.
 *
 * WHY SOME CELLS ARE `it.failing`. A hold that stands fails its cell, and `.failing` is the statement of that: the
 * suite stays green while the hold stands, and the day the hold ends the cell turns red with "marked as failing but it
 * passed", which is the signal to drop the marker. Do not delete a cell that turns red that way; take `.failing` off
 * it. H1 stands on every drain shipped so far. H2 on the map-backed store ends, because a close waits only for its own
 * sessions' writes and a flush only for the writes queued when it began, so that cell has no marker. The SQL H2 cells
 * keep theirs until a run against a database shows that they end.
 *
 * `.failing` reads ANY failure as the expected one, so each cell counts its assertions (see {@link expectResolved}):
 * a close or flush that rejects, and a setup that never reaches the verdict, turn the cell red, marked or not. Only a
 * hang is the failure the marker stands for.
 */
import { afterEach, beforeEach, describe, expect, it, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { HeldBackend, heldClient, holdOn } from "./held-session-backend";
import { openLeaseDb, ROW_LEASE_BACKENDS, STILL, transcript } from "./sql-session-lease-fixture";

const HELD = "a write that is never let go";
const MINE = "a line of the session that closes";
const OTHER = "a line of an unrelated session";
/** The two session ids, carried in the headers alone: no filename here holds an id or a timestamp. */
const MINE_ID = "01a1f000-0000-7000-8000-0000000000e1";
const OTHER_ID = "01a1f000-0000-7000-8000-0000000000e2";
/**
 * How `step` ended within `ms`, or "hung" when it had not ended by then.
 *
 * A real deadline is the measurement here, not a guess at a race: the question is whether a wait that no event will
 * ever end returns anyway, so there is no signal to await, and a fake clock does not drive the store's writer. The
 * fixtures these probes sit beside measure the same way (`endsMeanwhile`).
 */
async function within(step: Promise<unknown>, ms: number): Promise<string> {
	const outcome = step.then(
		() => "ended",
		(error: unknown) => `failed: ${error instanceof Error ? error.constructor.name : String(error)}`,
	);
	return await Promise.race([outcome, Bun.sleep(ms).then(() => "hung")]);
}

/**
 * The window these probes give a wait before they call it hung. Long enough that an ended wait is the store's doing,
 * not a race.
 *
 * When a close takes a deadline of its own, set that deadline to {@link CLOSE_DEADLINE_MS} in the manager under test:
 * it is a third of the window, so a close that keeps its deadline ends well inside it and H1 goes green, while a close
 * with no deadline still reads as "hung". Both are set here, in the test, so a run needs no environment.
 */
const DEADLINE_MS = 3_000;

/** What a close's own deadline is set to where it has one; a third of {@link DEADLINE_MS}. */
export const CLOSE_DEADLINE_MS = DEADLINE_MS / 3;

/** A URL a run gives when it means none: whitespace only, as an empty templated variable can leave it. */
const BLANK_URL = "  ";
/** Set in the child of the blank-URL row (see the end of this file), which runs only the SQL cells. */
const BLANK_URL_CHILD = process.env.OMP_TEST_BLANK_URL_CHILD === "1";
if (BLANK_URL_CHILD) {
	// For the row: the URLs the child saw, and what the fixture made of them.
	const raw = [process.env.OMP_TEST_SQL_POSTGRES_URL ?? null, process.env.OMP_TEST_SQL_MYSQL_URL ?? null];
	const resolved = Object.fromEntries(ROW_LEASE_BACKENDS.map(({ adapter, url }) => [adapter, url ?? null]));
	console.log(`blank-url-child ${JSON.stringify({ raw, resolved })}`);
}

/**
 * A hang cell's verdict, as exactly two assertions; each cell declares `expect.assertions(2)` before its setup.
 *
 * 1. Neither wait REJECTED. A rejection has settled the wait, not resolved it, and is a fault of its own. Under
 *    `it.failing` a failed assertion reads green, but a short assertion count reads red (bun 1.4.5): this assertion
 *    throws before the second, one of two is counted, and the cell is red whether it is marked or not.
 * 2. Both waits RESOLVED ("ended"). A hang fails here with both counted: the failure `.failing` stands for. When both
 *    resolve, the marked cell reads "marked as failing but it passed".
 *
 * A setup that throws (a refused database, say) counts none of two, and a hold that is never met runs into the cell's
 * timeout; both read red, so a backend that is not there cannot score as a pass.
 */
function expectResolved(outcome: Record<string, string>): void {
	expect(Object.entries(outcome).filter(([, how]) => how.startsWith("failed"))).toEqual([]);
	expect(outcome).toEqual(Object.fromEntries(Object.keys(outcome).map(key => [key, "ended"])));
}

/**
 * A cell's setup and measurement, with a throw printed before it propagates. Under `it.failing` the throw reads green
 * and the short assertion count reads red, and bun prints the count without the cause. A setup that throws while its
 * `await using` cleanup also throws arrives as a SuppressedError, whose own message is empty: both causes are printed.
 */
async function measured(step: () => Promise<Record<string, string>>): Promise<Record<string, string>> {
	try {
		return await step();
	} catch (error) {
		const causes = error instanceof SuppressedError ? [error.suppressed, "cleanup:", error.error] : [error];
		console.error("hang cell: setup threw before the verdict:", ...causes);
		throw error;
	}
}

describe("a close and a flush against a write that never settles (map-backed store)", () => {
	let dir: string;

	beforeEach(async () => {
		AgentRegistry.resetGlobalForTests();
		dir = await mkdtemp(path.join(tmpdir(), "drain-close-hang-"));
	});

	afterEach(async () => {
		AgentRegistry.resetGlobalForTests();
		AsyncJobManager.resetForTests();
		await rm(dir, { recursive: true, force: true });
	});

	it.failing(
		"H1: a close ends although a write this manager started never settles",
		async () => {
			expect.assertions(2);
			// A close that ends is right whether it reports the unsettled write or not, so long as it resolves; a close
			// that hangs is the stall.
			expectResolved(
				await measured(async () => {
					const backend = new HeldBackend(HELD);
					const storage = new IndexedSessionStorage(backend);
					await storage.initialize();
					const file = path.join(dir, "sessions", "-project-", "current.jsonl");
					await storage.writeText(file, transcript(MINE_ID, MINE, dir));
					const manager = await SessionManager.open(file, undefined, storage, {
						initialCwd: dir,
						suppressBreadcrumb: true,
					});
					manager.appendMessage(createAssistantMessage(HELD));
					await backend.issued.promise;
					// Which wait holds: a flush reaches the disk queue and the drain of this manager own file, and nothing
					// else a close waits for. A flush that ends while the close hangs puts the wait in one of the close own
					// waits.
					const flushing = manager.flush();
					const flushed = await within(flushing, DEADLINE_MS);
					const closing = manager.close();
					const closed = await within(closing, DEADLINE_MS);
					backend.release();
					await Promise.allSettled([flushing, closing]);
					return { flushed, closed };
				}),
			);
		},
		30_000,
	);

	it("H2: a flush and a close end although an unrelated session's write never settles", async () => {
		expect.assertions(2);
		expectResolved(
			await measured(async () => {
				const backend = new HeldBackend(HELD);
				const storage = new IndexedSessionStorage(backend);
				await storage.initialize();
				const sessions = path.join(dir, "sessions", "-project-");
				const otherFile = path.join(sessions, "other.jsonl");
				const mineFile = path.join(sessions, "current.jsonl");
				await storage.writeText(otherFile, transcript(OTHER_ID, OTHER, dir));
				await storage.writeText(mineFile, transcript(MINE_ID, MINE, dir));
				const other = await SessionManager.open(otherFile, undefined, storage, {
					initialCwd: dir,
					suppressBreadcrumb: true,
				});
				const mine = await SessionManager.open(mineFile, undefined, storage, {
					initialCwd: dir,
					suppressBreadcrumb: true,
				});
				other.appendMessage(createAssistantMessage(`${OTHER} ${HELD}`));
				await backend.issued.promise;
				mine.appendMessage(createAssistantMessage(MINE));
				const flushing = mine.flush();
				const flushed = await within(flushing, DEADLINE_MS);
				const closing = mine.close();
				const closed = await within(closing, DEADLINE_MS);
				backend.release();
				await Promise.allSettled([flushing, closing, other.close()]);
				return { flushed, closed };
			}),
		);
	}, 30_000);
});

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`a close and a flush against a write that never settles (${adapter})`, () => {
		beforeEach(() => {
			AgentRegistry.resetGlobalForTests();
		});

		afterEach(() => {
			AgentRegistry.resetGlobalForTests();
			AsyncJobManager.resetForTests();
		});

		it.failing(
			"H1: a close ends although a write this manager started never settles",
			async () => {
				expect.assertions(2);
				expectResolved(
					await measured(async () => {
						await using db = await openLeaseDb(adapter, url ?? "");
						const hold = holdOn(HELD);
						// No claim here: a refused lease would move the manager to a new id, and the id is what the header
						// carries.
						const storage = await db.open({
							claims: false,
							lease: STILL,
							wrap: client => heldClient(client, hold),
						});
						const dir = db.dir.path();
						const file = path.join(dir, "sessions", "-project-", "current.jsonl");
						await storage.writeText(file, transcript(MINE_ID, MINE, dir));
						const manager = await SessionManager.open(file, undefined, storage, {
							initialCwd: dir,
							suppressBreadcrumb: true,
						});
						manager.appendMessage(createAssistantMessage(HELD));
						await hold.met;
						// Which wait holds; see the map-backed probe of the same name.
						const flushing = manager.flush();
						const flushed = await within(flushing, DEADLINE_MS);
						const closing = manager.close();
						const closed = await within(closing, DEADLINE_MS);
						hold.open();
						await Promise.allSettled([flushing, closing]);
						return { flushed, closed };
					}),
				);
			},
			60_000,
		);

		it.failing(
			"H2: a flush and a close end although an unrelated session's write never settles",
			async () => {
				expect.assertions(2);
				expectResolved(
					await measured(async () => {
						await using db = await openLeaseDb(adapter, url ?? "");
						const hold = holdOn(HELD);
						const storage = await db.open({
							claims: false,
							lease: STILL,
							wrap: client => heldClient(client, hold),
						});
						const dir = db.dir.path();
						const sessions = path.join(dir, "sessions", "-project-");
						const otherFile = path.join(sessions, "other.jsonl");
						const mineFile = path.join(sessions, "current.jsonl");
						await storage.writeText(otherFile, transcript(OTHER_ID, OTHER, dir));
						await storage.writeText(mineFile, transcript(MINE_ID, MINE, dir));
						const other = await SessionManager.open(otherFile, undefined, storage, {
							initialCwd: dir,
							suppressBreadcrumb: true,
						});
						const mine = await SessionManager.open(mineFile, undefined, storage, {
							initialCwd: dir,
							suppressBreadcrumb: true,
						});
						other.appendMessage(createAssistantMessage(`${OTHER} ${HELD}`));
						await hold.met;
						mine.appendMessage(createAssistantMessage(MINE));
						const flushing = mine.flush();
						const flushed = await within(flushing, DEADLINE_MS);
						const closing = mine.close();
						const closed = await within(closing, DEADLINE_MS);
						hold.open();
						await Promise.allSettled([flushing, closing, other.close()]);
						return { flushed, closed };
					}),
				);
			},
			60_000,
		);
	});
}

/** The SQL hang cells of a bun JUnit report, as "<backend> H1|H2" with pass, fail or skip. */
function sqlCells(xml: string): Array<{ cell: string; outcome: "pass" | "fail" | "skip" }> {
	const cells: Array<{ cell: string; outcome: "pass" | "fail" | "skip" }> = [];
	for (const [, attrs = "", body = ""] of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
		const backend = /classname="[^"]*\((postgres|mysql)\)"/.exec(attrs)?.[1];
		const hold = /\bname="(H[12]):/.exec(attrs)?.[1];
		if (!backend || !hold) continue;
		const outcome = /<skipped/.test(body) ? "skip" : /<failure|<error/.test(body) ? "fail" : "pass";
		cells.push({ cell: `${backend} ${hold}`, outcome });
	}
	return cells;
}

/**
 * A whitespace-only URL is truthy, so `describe.skipIf(!url)` runs the SQL cells and their setup throws in the
 * fixture's client. Under `it.failing` that throw scores as a pass unless the cell counts its assertions: the first
 * version of this file scored all four SQL cells so. This row runs those cells in a child with both URLs set to two
 * spaces and asserts the OUTCOME: no cell passes. While the fixture hands a blank URL through, each cell must have run
 * and failed (none of its two assertions reached); once the fixture reads a blank URL as none, each cell must be
 * skipped. The row is green on both sides of that change and red on any pass. On a box where a client given no URL
 * reaches a server by its defaults, the cells can run and pass while the fixture hands the blank through: the row reads
 * that as the fault it is.
 */
test.skipIf(BLANK_URL_CHILD)(
	"a blank SQL URL lets no hang cell pass",
	async () => {
		const packageDir = path.join(import.meta.dir, "..", "..");
		const dir = await mkdtemp(path.join(tmpdir(), "drain-close-hang-blank-"));
		try {
			const report = path.join(dir, "junit.xml");
			const child = Bun.spawn(
				[
					process.execPath,
					"test",
					path.relative(packageDir, import.meta.path),
					"-t",
					"never settles \\((postgres|mysql)\\)",
					"--reporter=junit",
					"--reporter-outfile",
					report,
				],
				{
					cwd: packageDir,
					env: {
						...process.env,
						OMP_TEST_SQL_POSTGRES_URL: BLANK_URL,
						OMP_TEST_SQL_MYSQL_URL: BLANK_URL,
						OMP_TEST_BLANK_URL_CHILD: "1",
						TMPDIR: dir,
					},
					stdout: "pipe",
					stderr: "pipe",
					timeout: 60_000,
				},
			);
			const [, out, err] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			const seen = JSON.parse(/blank-url-child (.*)/.exec(out + err)?.[1] ?? "null") as {
				raw: Array<string | null>;
				resolved: Record<string, string | null>;
			} | null;
			const cells = sqlCells(await Bun.file(report).text());
			console.log(JSON.stringify({ seen, cells }));
			expect(seen?.raw).toEqual([BLANK_URL, BLANK_URL]);
			expect(cells.filter(({ outcome }) => outcome === "pass")).toEqual([]);
			// Which of the two right outcomes: a cell that got the blank URL ran, a cell whose URL the fixture dropped did
			// not. The first also shows the child's filter selected the cells.
			expect(cells).toEqual(
				["postgres H1", "postgres H2", "mysql H1", "mysql H2"].map(cell => ({
					cell,
					outcome: seen?.resolved[cell.split(" ")[0]] === null ? "skip" : "fail",
				})),
			);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	},
	90_000,
);
