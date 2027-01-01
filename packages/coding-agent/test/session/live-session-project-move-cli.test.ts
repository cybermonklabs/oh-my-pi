/**
 * `omp mv` of a project while a live session writes inside it. The move must not leave the session behind: either
 * the move is refused while the session lives, or the session is frozen for the move and goes on at the new
 * directory. The same row runs for a session kept in files and for one kept in each SQL store; the command is the
 * real `omp mv`, in a process of its own, with the profile's storage settings and the daemon both share.
 */
import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { sessionHeaderFromPrefix } from "@oh-my-pi/pi-coding-agent/session/session-header-id";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sessionDirForCwd } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	SqlSessionStorage,
	type SqlSessionStorageAdapter,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { __saveDirsForTests, getSessionsDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { TestDaemon } from "../fixtures/daemon-proc-harness";
import { withEnv } from "../helpers/Ucodingagen4";
import { assistant } from "../helpers/refusing-session-stores";
import { openTestSqlClient } from "../helpers/sql-session-storage";
import { cliDatabase, LEASE_BACKENDS, userTurn } from "./sql-session-lease-fixture";

const CLI = path.join(import.meta.dir, "../../src/cli.ts");

/** The live session's store, the storage settings `omp` gets for it, and a read of a path as a fresh reader sees it. */
interface LiveStore {
	storage: SessionStorage;
	env: Record<string, string>;
	readBack(file: string): Promise<string | undefined>;
}

function fileStore(): LiveStore {
	return {
		storage: new FileSessionStorage(),
		env: { OMP_SESSION_STORAGE: "file" },
		readBack: file =>
			Bun.file(file)
				.text()
				.catch(() => undefined),
	};
}

/** A SQL store under the CLI's default table names, opened as the CLI opens one (it claims what it writes). */
async function sqlStore(
	adapter: SqlSessionStorageAdapter,
	url: string | undefined,
	root: string,
	cleanup: AsyncDisposableStack,
): Promise<LiveStore> {
	let dsn = `sqlite://${path.join(root, "sessions.db")}`;
	if (adapter !== "sqlite") {
		if (!url) throw new Error(`no server for ${adapter}`);
		dsn = cleanup.use(await cliDatabase(adapter, url)).dsn;
	}
	const dsnFile = path.join(root, "session.dsn");
	await Bun.write(dsnFile, `${dsn}\n`);
	const client = openTestSqlClient(dsn);
	cleanup.defer(() => client.close());
	const storage = await SqlSessionStorage.create({ client, claims: true });
	cleanup.defer(async () => {
		await storage.releaseHeldClaims?.();
		await storage.drain().catch(() => undefined);
	});
	await storage.refresh();
	return {
		storage,
		env: { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile },
		async readBack(file) {
			const readerClient = openTestSqlClient(dsn);
			try {
				const reader = await SqlSessionStorage.create({ client: readerClient, claims: false });
				await reader.refresh();
				const text = reader.existsSync(file) ? await reader.readText(file) : undefined;
				await reader.drain();
				return text;
			} finally {
				await readerClient.close();
			}
		},
	};
}

async function omp(args: string[], env: Record<string, string>, cwd: string) {
	const child = Bun.spawn([process.execPath, CLI, ...args], {
		cwd,
		env: { ...process.env, NO_COLOR: "1", PI_NO_TITLE: "1", ...env },
		stdout: "pipe",
		stderr: "pipe",
		timeout: 45_000,
	});
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { code, stdout, stderr };
}

const rows: Array<{ name: string; adapter?: SqlSessionStorageAdapter; url?: string; runs: boolean }> = [
	{ name: "files", runs: true },
	...LEASE_BACKENDS.map(({ adapter, url }) => ({ name: adapter, adapter, url, runs: adapter === "sqlite" || !!url })),
];

describe("omp mv of a project a live session writes in", () => {
	for (const row of rows) {
		(row.runs ? it : it.skip)(
			`refuses the move, or freezes the session and it goes on at the new directory (${row.name})`,
			async () => {
				await using cleanup = new AsyncDisposableStack();
				const temp = TempDir.createSync("@omp-mv-live-");
				cleanup.defer(() => temp.remove());
				const root = await fs.realpath(temp.path());
				const agentDir = path.join(root, "agent");
				const source = path.join(root, "before");
				const destination = path.join(root, "after");
				await Bun.write(path.join(source, "keep.txt"), "workspace data");
				cleanup.defer(__saveDirsForTests());
				setAgentDir(agentDir);
				const { daemon } = await TestDaemon.start();
				cleanup.defer(() => daemon.dispose());
				const daemonEnv = { OMP_DAEMON_DIR: daemon.dir, OMP_DAEMON_TCP: "" };

				// The session lives, and ends, with the daemon named, as a session of this profile would.
				const observed = await withEnv(daemonEnv, async () => {
					await using live = new AsyncDisposableStack();
					const store = row.adapter ? await sqlStore(row.adapter, row.url, root, live) : fileStore();
					const manager = SessionManager.create(
						source,
						sessionDirForCwd(source, getSessionsDir()),
						store.storage,
						{
							suppressBreadcrumb: true,
						},
					);
					live.defer(() => manager.close());
					manager.appendMessage(userTurn("before the move"));
					manager.appendMessage(assistant("a reply"));
					await manager.flush();
					const id = manager.getSessionId();
					const freeze = vi.spyOn(manager, "freezeProjectJournal");

					const mv = await omp(
						["mv", source, destination],
						{ PI_CODING_AGENT_DIR: agentDir, ...daemonEnv, ...store.env },
						root,
					);

					let laterWrite = "accepted";
					try {
						manager.appendMessage(userTurn("after the move"));
						await manager.flush();
					} catch (error) {
						laterWrite = `refused: ${(error as Error).message}`;
					}
					const file = manager.getSessionFile();
					const stored = file ? await store.readBack(file) : undefined;
					const header = stored === undefined ? undefined : sessionHeaderFromPrefix(Buffer.from(stored))?.header;
					const where = (dir: string | undefined): string =>
						dir === source ? "the old directory" : dir === destination ? "the new directory" : String(dir);
					const bucket = (journal: string | undefined): string =>
						journal === undefined
							? "none"
							: path.dirname(journal) === sessionDirForCwd(source, getSessionsDir())
								? "the old directory's bucket"
								: path.dirname(journal) === sessionDirForCwd(destination, getSessionsDir())
									? "the new directory's bucket"
									: journal;
					return {
						move:
							mv.code === 0
								? "moved"
								: mv.stderr.includes(`Close active OMP session ${id} before moving this directory`)
									? "refused: the session is live"
									: `failed (${mv.code}): ${mv.stderr.trim().slice(-400)}`,
						sourceDir: (await fs.stat(source).catch(() => undefined)) ? "still there" : "moved away",
						frozen: freeze.mock.calls.length > 0,
						sessionCwd: where(manager.getCwd()),
						journal: bucket(file),
						laterTurn: stored?.includes("after the move")
							? `recorded, header cwd ${where(header?.cwd)}`
							: laterWrite === "accepted"
								? "not recorded"
								: laterWrite,
					};
				});

				const refused = {
					move: "refused: the session is live",
					sourceDir: "still there",
					frozen: false,
					sessionCwd: "the old directory",
					journal: "the old directory's bucket",
					laterTurn: "recorded, header cwd the old directory",
				};
				const frozenAndMoved = {
					move: "moved",
					sourceDir: "moved away",
					frozen: true,
					sessionCwd: "the new directory",
					journal: "the new directory's bucket",
					laterTurn: "recorded, header cwd the new directory",
				};
				// A move that went ahead must have frozen the session and moved it along; any other result must be the refusal.
				expect(observed).toEqual(observed.move === "moved" ? frozenAndMoved : refused);
			},
			60_000,
		);
	}
});
