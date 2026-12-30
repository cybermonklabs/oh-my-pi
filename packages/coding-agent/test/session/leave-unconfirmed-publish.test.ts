/**
 * A database store answers a whole write of a session only later, and can still refuse it. A way out of the session
 * waits for that answer: once it resolves, the session's last turn is stored, for any reader of the database. A refusal
 * keeps the session, with its turn, until the store takes it or a second newSession() leaves it behind. On SQLite; also
 * on PostgreSQL and MySQL where `OMP_TEST_SQL_POSTGRES_URL` and `OMP_TEST_SQL_MYSQL_URL` name a server.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { assistant } from "../helpers/refusing-session-stores";
import { useAgentDir } from "../helpers/settings-test-state";
import { LEASE_BACKENDS, openLeaseDb, reserveWrapped } from "./sql-session-lease-fixture";

const LAST = "the last reply";
const WAYS = {
	"newSession()": (manager: SessionManager) => manager.newSession(),
	"fork()": (manager: SessionManager) => manager.fork(),
};

/** The database's answer to the writes of one session file: none until the test gives one. */
interface Answer {
	/** Resolves once a write of the file waits for its answer. */
	readonly asked: Promise<void>;
	take(): void;
	refuse(): void;
}

function readOnly(): Error {
	return Object.assign(new Error("cannot execute INSERT in a read-only transaction"), {
		name: "PostgresError",
		code: "ERR_POSTGRES_SERVER_ERROR",
		errno: "25006",
	});
}

/** `client`, whose writes that name `file()` wait for the {@link Answer} and then run, or fail as in a read-only database. */
function answering(
	client: SqlSessionStorageClient,
	file: () => string | undefined,
): { client: SqlSessionStorageClient; answer: Answer } {
	const asked = Promise.withResolvers<void>();
	const answered = Promise.withResolvers<void>();
	let refuses = false;
	const wrap = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			const target = file();
			if (target !== undefined && /^\s*(?:INSERT|UPDATE|WITH)\b/i.test(query) && values?.includes(target)) {
				asked.resolve();
				await answered.promise;
				if (refuses) throw readOnly();
			}
			return executor.unsafe(query, values);
		},
	});
	return {
		client: {
			options: client.options,
			unsafe: wrap(client).unsafe,
			transaction: run => client.transaction(transaction => run(wrap(transaction))),
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, wrap),
		},
		answer: {
			asked: asked.promise,
			take() {
				refuses = false;
				answered.resolve();
			},
			refuse() {
				refuses = true;
				answered.resolve();
			},
		},
	};
}

const cleanup: AsyncDisposableStack[] = [];

afterEach(async () => {
	for (const stack of cleanup.splice(0)) await stack.disposeAsync();
});

/** A new session whose first turn is on its way to the database as one whole write. */
async function publishing({ adapter, url }: (typeof LEASE_BACKENDS)[number]) {
	const stack = new AsyncDisposableStack();
	cleanup.push(stack);
	const db = stack.use(await openLeaseDb(adapter, url ?? ""));
	useAgentDir(stack, db.dir.join("agent"));
	const live: { file?: string; answer?: Answer } = {};
	const storage = await db.open({
		claims: false,
		wrap: (client: SqlSessionStorageClient) => {
			const wrapped = answering(client, () => live.file);
			live.answer = wrapped.answer;
			return wrapped.client;
		},
	});
	const reader = await db.open({ claims: false });
	const cwd = db.dir.path();
	const manager = SessionManager.create(cwd, path.join(cwd, "sessions"), storage, { suppressBreadcrumb: true });
	const { answer } = live;
	if (!answer) throw new Error("the store has no client");
	stack.defer(async () => {
		answer.take();
		await manager.close().catch(() => {});
	});
	await manager.loadSessionScope();
	const file = manager.getSessionFile();
	if (!file) throw new Error("the session has no file");
	live.file = file;
	manager.appendMessage({ role: "user", content: "the question", timestamp: 1 });
	manager.appendMessage(assistant(LAST));
	return {
		manager,
		file,
		answer,
		/** How often another process that looks at the database now finds the turn in the session's file. */
		async stored(): Promise<number> {
			await reader.refresh();
			return (await reader.exists(file)) ? (await reader.readText(file)).split(LAST).length - 1 : 0;
		},
	};
}

const holds = (manager: SessionManager): number => JSON.stringify(manager.getEntries()).split(LAST).length - 1;

for (const backend of LEASE_BACKENDS) {
	describe.skipIf(!backend.url)(`a session whose whole write ${backend.adapter} has not answered`, () => {
		for (const [way, leave] of Object.entries(WAYS)) {
			it(`is left by ${way} only once the write is stored`, async () => {
				const { manager, file, answer, stored } = await publishing(backend);
				let left = false;
				const leaving = leave(manager).then(() => {
					left = true;
				});
				await answer.asked;
				// A way out that does not wait gives no signal when it is over: a real 100 ms lets it answer.
				await Bun.sleep(100);
				expect({ left, stayed: manager.getSessionFile() === file }).toEqual({ left: false, stayed: true });
				answer.take();
				await leaving;
				expect(await stored()).toBe(1);
				expect(manager.getSessionFile()).not.toBe(file);
			});

			it(`is kept by ${way} when the write is refused, and left once it is stored`, async () => {
				const { manager, file, answer, stored } = await publishing(backend);
				const leaving = leave(manager).then(
					() => "left",
					(error: Error) => error.message,
				);
				await answer.asked;
				answer.refuse();
				expect(await leaving).toContain("read-only");
				expect({ stayed: manager.getSessionFile() === file, held: holds(manager), stored: await stored() }).toEqual(
					{
						stayed: true,
						held: 1,
						stored: 0,
					},
				);

				answer.take();
				await leave(manager);
				expect(await stored()).toBe(1);
				expect(manager.getSessionFile()).not.toBe(file);
			});
		}

		it("is left behind by a second newSession() while the store refuses the write, and by no fork()", async () => {
			const { manager, file, answer } = await publishing(backend);
			answer.refuse();
			await expect(manager.fork()).rejects.toThrow("read-only");
			await expect(manager.fork()).rejects.toThrow("read-only");
			await expect(manager.newSession()).rejects.toThrow("read-only");
			expect(manager.getSessionFile()).toBe(file);
			await manager.newSession();
			expect(manager.getSessionFile()).not.toBe(file);
		});
	});
}
