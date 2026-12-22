/**
 * On PostgreSQL, a session that writes its last turn and closes while the first load of its directory is held in the
 * store's reserved connection stays present and listed once that load lands: the load predates the last write, and
 * the close's release waits for it. Runs where `OMP_TEST_SQL_POSTGRES_URL` names a throwaway server.
 */
import { expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { assistant } from "../helpers/refusing-session-stores";
import { useAgentDir } from "../helpers/settings-test-state";
import { openLeaseDb, reserveWrapped, userTurn } from "./sql-session-lease-fixture";

interface HeldRangeRead {
	client: SqlSessionStorageClient;
	arm(): void;
	reached: Promise<void>;
	release(): void;
}

/**
 * `client`, whose reserved connections hold the first directory range read after `arm()` until `release()`. Not
 * `gatedClient`: that holds every matching statement until it opens, also in `transaction()`, where this holds one
 * read, once, as it starts.
 */
function holdNextRangeRead(client: SqlSessionStorageClient): HeldRangeRead {
	let armed = false;
	const reached = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const held = async (query: string): Promise<void> => {
		if (!armed || !/SELECT path, mtime_ms, byte_len FROM/.test(query) || !/COLLATE "C" >=/.test(query)) return;
		armed = false;
		reached.resolve();
		await gate.promise;
	};
	const wrapped: SqlSessionStorageClient = {
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		transaction: callback => client.transaction(callback),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, connection => ({
			unsafe: async (query, values) => {
				await held(query);
				return connection.unsafe(query, values);
			},
		})),
	};
	return {
		client: wrapped,
		arm: () => {
			armed = true;
		},
		reached: reached.promise,
		release: () => gate.resolve(),
	};
}

it.skipIf(!process.env.OMP_TEST_SQL_POSTGRES_URL)(
	"a session closing during its directory's first load stays listed and present (postgres)",
	async () => {
		await using db = await openLeaseDb("postgres", process.env.OMP_TEST_SQL_POSTGRES_URL!);
		await using cleanup = new AsyncDisposableStack();
		useAgentDir(cleanup, db.dir.join("agent"));
		let held!: HeldRangeRead;
		const storage = await db.open({
			claims: false,
			load: false,
			wrap: client => {
				held = holdNextRangeRead(client);
				return held.client;
			},
		});
		const dir = db.dir.join("sessions", "parent-subdir");
		const child = SessionManager.create(db.dir.path(), dir, storage, { suppressBreadcrumb: true });
		child.appendMessage(userTurn("child question"));
		child.appendMessage(assistant("child answer"));
		await child.flush();
		const file = child.getSessionFile()!;
		held.arm();
		const loading = storage.refresh({ dirs: [dir] });
		await held.reached;
		child.appendMessage(userTurn("child's last turn"));
		child.appendMessage(assistant("child's last answer"));
		await child.close();
		held.release();
		await loading;
		const answers = {
			stored: ((await db.row(file))?.content ?? "").includes("child's last answer"),
			isLoaded: storage.isLoaded(file),
			existsSync: storage.existsSync(file),
			listed: storage.listFilesSync(dir, "*.jsonl"),
		};
		console.log("RELEASE_DURING_LOAD_POSTGRES", JSON.stringify(answers));
		expect(answers.stored).toBe(true);
		expect(answers.existsSync).toBe(true);
		expect(answers.listed).toEqual([file]);
	},
);
