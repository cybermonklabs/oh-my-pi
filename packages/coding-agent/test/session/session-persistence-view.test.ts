/**
 * `SessionManager.persistenceView()`, the synchronous answer of the exits that cannot wait for a store read, on real
 * SQL and Redis store states and on local file storage, through the fatal recovery hint `AgentSession` registers.
 * Postmortem's forced exit takes the hint providers before its cleanup, which closes the session, and reads them after
 * it; a provider that gives no hint prints no `[Recovery]` line. A never-written session is absent and a first write
 * the store has not acknowledged is pending, and neither gets a hint; once the store acknowledges the write, the
 * session is confirmed and gets one. After the close of a session in another project's directory, whose key the store
 * let go of, the view is unknown and no hint prints, though the store holds the session (the asynchronous check, which
 * reads it by its key, finds it). A session of the role's own directory stays confirmed after its close, and keeps its
 * hint. Local file storage answers from its own check of the file on disk, so a session there keeps its hint after
 * its close too.
 *
 * SQLite and local files always; PostgreSQL, MariaDB and Redis where `OMP_TEST_SQL_POSTGRES_URL`,
 * `OMP_TEST_SQL_MYSQL_URL` and `OMP_TEST_REDIS_URL` name throwaway servers. Redis runs the close of a session in
 * another project's directory.
 */
import { afterEach, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { resumeCommand } from "@oh-my-pi/pi-coding-agent/utils/resume-command";
import { postmortem, TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient, SQL } from "bun";
import { assistant } from "../helpers/refusing-session-stores";
import { HeldSqlClient } from "../helpers/sql-session-storage";
import { createTestSession } from "../utilities";
import { LEASE_BACKENDS, openLeaseDb, transcript, userTurn } from "./sql-session-lease-fixture";

type HintProvider = () => postmortem.FatalRecoveryHint | undefined;

const ID = "01a1f100-0000-7000-8000-0000000000f7";
const REDIS_URL = process.env.OMP_TEST_REDIS_URL;

afterEach(() => vi.restoreAllMocks());

/**
 * The fatal recovery hint providers registered from now on, kept as postmortem's forced exit keeps them: taken before
 * the exit's cleanup, which unregisters a session's own, and read after it.
 */
function takeHintProviders(): HintProvider[] {
	const providers: HintProvider[] = [];
	vi.spyOn(postmortem, "registerFatalRecoveryHint").mockImplementation(provider => {
		providers.push(provider);
		return () => {};
	});
	return providers;
}

/** The commands the `[Recovery]` block would list: each provider's, where it gives one. */
function hintCommands(providers: readonly HintProvider[]): string[] {
	return providers.flatMap(provider => provider()?.command ?? []);
}

it("a first write the store has not acknowledged is pending and gets no recovery hint; acknowledged, it is confirmed and gets one", async () => {
	using cwd = TempDir.createSync("@omp-persistence-view-");
	const sqlite = new SQL("sqlite::memory:");
	const client = new HeldSqlClient(sqlite);
	const storage = await SqlSessionStorage.create({ client });
	const dir = path.resolve("/sessions/role");
	await storage.load({ dirs: [dir] });
	const providers = takeHintProviders();
	const manager = SessionManager.create(cwd.path(), dir, storage, { suppressBreadcrumb: true });
	const testSession = await createTestSession({ sessionManager: manager });
	let firstWrite: Promise<void> | undefined;
	try {
		const fresh = { view: manager.persistenceView(), hints: hintCommands(providers) };
		client.holdQueryPrefix = "INSERT INTO omp_session_files";
		client.holdNextReplace = true;
		firstWrite = manager.ensureOnDisk();
		await client.replaceStarted.promise;
		const pending = { view: manager.persistenceView(), hints: hintCommands(providers) };
		client.allowReplace.resolve();
		await firstWrite;
		const confirmed = { view: manager.persistenceView(), hints: hintCommands(providers) };
		expect(fresh).toEqual({ view: "absent", hints: [] });
		expect(pending).toEqual({ view: "pending", hints: [] });
		expect(confirmed).toEqual({ view: "confirmed", hints: [resumeCommand(manager.getSessionId())] });
	} finally {
		client.allowReplace.resolve();
		await firstWrite;
		await testSession.cleanup();
		await sqlite.end();
	}
});

for (const { adapter, url } of LEASE_BACKENDS) {
	for (const where of ["another project's directory", "the role's own directory"] as const) {
		const own = where === "the role's own directory";
		it.skipIf(!url)(
			`a forced exit after the close of a session in ${where} finds it ${own ? "confirmed and prints its hint" : "unknown and prints no hint"} (${adapter})`,
			async () => {
				await using db = await openLeaseDb(adapter, url!, { durable: true });
				const roleDir = db.dir.join("sessions", "role");
				const file = path.join(
					own ? roleDir : db.dir.join("sessions", "other"),
					`2026-12-05T00-00-00-001Z_${ID}.jsonl`,
				);
				const writer = await db.open({ claims: false, load: false });
				await writer.writeText(file, transcript(ID, "stored turn", db.dir.path()));
				await writer.drain();
				const storage = await db.open({ load: false });
				// The role's own directory, as a start loads it; the session is opened by its key.
				await storage.load({ dirs: [roleDir] });
				const providers = takeHintProviders();
				const manager = await SessionManager.open(file, undefined, storage, { suppressBreadcrumb: true });
				const testSession = await createTestSession({ sessionManager: manager });
				try {
					manager.appendMessage(userTurn("a new turn"));
					manager.appendMessage(assistant("a new reply"));
					await manager.flush();
					const live = { view: manager.persistenceView(), hints: hintCommands(providers) };
					// The forced exit's cleanup closes the session; postmortem reads the providers it took before, after it.
					await testSession.session.dispose();
					const afterClose = { view: manager.persistenceView(), hints: hintCommands(providers) };
					const stored = await manager.isSessionConfirmedOnDisk();
					expect(live).toEqual({ view: "confirmed", hints: [resumeCommand(ID)] });
					expect(afterClose).toEqual(
						own ? { view: "confirmed", hints: [resumeCommand(ID)] } : { view: "unknown", hints: [] },
					);
					expect(stored).toBe(true);
				} finally {
					await testSession.cleanup();
				}
			},
		);
	}
}

it("a forced exit after the close of a session on local file storage finds it confirmed and prints its hint", async () => {
	using cwd = TempDir.createSync("@omp-persistence-view-");
	const providers = takeHintProviders();
	const manager = SessionManager.create(cwd.path(), cwd.join("sessions"), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	const testSession = await createTestSession({ sessionManager: manager });
	try {
		manager.appendMessage(userTurn("a turn"));
		manager.appendMessage(assistant("a reply"));
		await manager.flush();
		const id = manager.getSessionId();
		const file = manager.getSessionFile();
		const live = { view: manager.persistenceView(), hints: hintCommands(providers) };
		// The forced exit's cleanup closes the session; postmortem reads the providers it took before, after it.
		await testSession.session.dispose();
		const afterClose = { view: manager.persistenceView(), hints: hintCommands(providers) };
		const stored = file !== undefined && (await Bun.file(file).exists());
		expect(live).toEqual({ view: "confirmed", hints: [resumeCommand(id)] });
		expect(afterClose).toEqual({ view: "confirmed", hints: [resumeCommand(id)] });
		expect(stored).toBe(true);
	} finally {
		await testSession.cleanup();
	}
});

it.skipIf(!REDIS_URL)(
	"a forced exit after the close of a session in another project's directory finds it unknown and prints no hint (redis)",
	async () => {
		using root = TempDir.createSync("@omp-persistence-view-redis-");
		await using stores = new AsyncDisposableStack();
		// The case's own key prefix. Deferred first, its removal runs last, on a client of its own, once every store
		// drained and closed its client; it removes only the keys under that prefix.
		const prefix = `omp-test:persistence-view:${crypto.randomUUID()}:`;
		stores.defer(async () => {
			const cleaner = new RedisClient(REDIS_URL!);
			try {
				const keys = (await cleaner.send("KEYS", [`${prefix}*`])) as string[];
				if (keys.length > 0) await cleaner.send("DEL", keys);
			} finally {
				cleaner.close();
			}
		});
		// Each store on a client of its own, as another process's store is.
		const open = async (): Promise<RedisSessionStorage> => {
			const client = new RedisClient(REDIS_URL!);
			stores.defer(() => client.close());
			const storage = await RedisSessionStorage.create({ client, prefix });
			stores.defer(() => storage.drain().catch(() => undefined));
			return storage;
		};
		const roleDir = root.join("sessions", "role");
		const file = root.join("sessions", "other", `2026-12-05T00-00-00-001Z_${ID}.jsonl`);
		const writer = await open();
		await writer.writeText(file, transcript(ID, "stored turn", root.path()));
		await writer.drain();
		const storage = await open();
		// The role's own directory, as a start loads it; the session is opened by its key.
		await storage.load({ dirs: [roleDir] });
		const providers = takeHintProviders();
		const manager = await SessionManager.open(file, undefined, storage, { suppressBreadcrumb: true });
		const testSession = await createTestSession({ sessionManager: manager });
		try {
			manager.appendMessage(userTurn("a new turn"));
			manager.appendMessage(assistant("a new reply"));
			await manager.flush();
			const live = { view: manager.persistenceView(), hints: hintCommands(providers) };
			// The forced exit's cleanup closes the session; postmortem reads the providers it took before, after it.
			await testSession.session.dispose();
			const afterClose = { view: manager.persistenceView(), hints: hintCommands(providers) };
			const stored = await manager.isSessionConfirmedOnDisk();
			expect(live).toEqual({ view: "confirmed", hints: [resumeCommand(ID)] });
			expect(afterClose).toEqual({ view: "unknown", hints: [] });
			expect(stored).toBe(true);
		} finally {
			await testSession.cleanup();
		}
	},
);
