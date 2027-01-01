/**
 * A manager on a client of the session storage thread (`session/storage-thread-entry.ts`) whose session another
 * manager deletes while the first holds it: in this process, through this process's thread, or in another omp
 * process, through that process's own thread on the same database (`./fixtures/sql-two-process-peer.ts`, `delete`).
 * The first manager then appends. In this process the session stays deleted, the later entries are written nowhere,
 * and the manager ends (`SessionStorage.onSessionDeleted`): a manager on a worker client (its spool, `SessionManager`
 * `#spoolEntry`) hears of it at its next entry (the thread answers its accept `"deleted"`) and is told by name (a
 * persistence error), and a manager on main's client (no spool) hears of it before the delete answers. From another
 * process the delete is refused by name, as the session's lease is held here, and the entries land. A plain unlink
 * is not a session delete: on either client the manager does not end, and writes the file again at its next entry.
 * Control: with no delete, the same entries land.
 *
 * PostgreSQL and the MySQL family (MySQL or MariaDB, whichever `OMP_TEST_SQL_MYSQL_URL` names): each row opens the
 * thread's SQL store on its own database.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { RemoteSessionStorage } from "@oh-my-pi/pi-coding-agent/session/remote-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SqlSessionStorageAdapter } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { type FaultThread, startFaultThread } from "./fixtures/storage-thread-fault-host";
import { cliDatabase } from "./sql-session-lease-fixture";

const BACKENDS: readonly { adapter: SqlSessionStorageAdapter; url: string | undefined }[] = [
	{ adapter: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ adapter: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
];

/** The exit's bound in these rows: long enough for every takeover a row lets finish. */
const EXIT_BOUND_MS = 4_000;

/** How long the peer process may take for one step before the row fails with its output. */
const PEER_STEP_MS = 30_000;

const PEER_FIXTURE = path.join(import.meta.dir, "fixtures", "sql-two-process-peer.ts");

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) {
		try {
			await cleanup();
		} catch {}
	}
});

/** A client of `thread` driven from this thread, as main's own client is (no spool). */
function client(thread: FaultThread, name: string): RemoteSessionStorage {
	const { ends } = thread.clientEnds(name);
	return new RemoteSessionStorage(ends, thread.capabilities, { onSyncFailure: err => err });
}

function userTurn(text: string) {
	return { role: "user" as const, content: [{ type: "text" as const, text }], timestamp: Date.now() };
}

/** `"answered"`, or the message the call was refused with. */
function outcome(call: Promise<unknown>): Promise<string> {
	return call.then(
		() => "answered",
		(error: Error) => error.message,
	);
}

/** What this process's store holds at `file` after a fresh read: `absent`, or the file's text. */
async function stored(storage: RemoteSessionStorage, file: string): Promise<string> {
	await storage.refresh?.({ paths: [file] });
	return storage.readText(file).then(
		text => text,
		(error: Error) => (error.message.includes("ENOENT") ? "absent" : `read failed: ${error.message}`),
	);
}

/**
 * Run the peer process in its `delete` mode on `file` (see the fixture): it opens a thread of its own on `dsn`,
 * deletes the session at `go`, and prints its outcome.
 */
async function deleteInAnotherProcess(dsn: string, file: string): Promise<string> {
	const child = Bun.spawn([process.execPath, PEER_FIXTURE], {
		cwd: path.join(import.meta.dir, "..", ".."),
		env: { ...process.env, TWO_PROCESS_SPEC: JSON.stringify({ dsn, mode: "delete", path: file }) },
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	cleanups.push(async () => {
		child.kill();
		await child.exited;
	});
	const stderr = new Response(child.stderr).text();
	const stdout = new Response(child.stdout).text();
	// The peer reads `go` after it printed PEER-READY; the line waits in its input until then.
	child.stdin.write("go\n");
	await child.stdin.end();
	// A real process that opens a store of its own: this bound only turns a hung peer into a failure that shows its
	// output; the row waits on the peer's end, not on the bound.
	const bound = Promise.withResolvers<"bound">();
	const timer = setTimeout(() => bound.resolve("bound"), PEER_STEP_MS);
	try {
		if ((await Promise.race([child.exited.then(() => "ended" as const), bound.promise])) === "bound") {
			child.kill();
			throw new Error(`the peer process ended no step within ${PEER_STEP_MS} ms\nstderr:\n${await stderr}`);
		}
	} finally {
		clearTimeout(timer);
	}
	const text = await stdout;
	const line = text.split("\n").find(candidate => candidate.startsWith("PEER-OUTCOME "));
	if (!line) throw new Error(`the peer process printed no outcome\nstdout:\n${text}\nstderr:\n${await stderr}`);
	const result = JSON.parse(line.slice("PEER-OUTCOME ".length)) as { deleted?: boolean; deleteError?: string };
	return result.deleted === true ? "answered" : (result.deleteError ?? "not deleted");
}

for (const { adapter, url } of BACKENDS) {
	describe.skipIf(!url)(`a manager whose session another manager deletes, on the storage thread (${adapter})`, () => {
		const forms = [
			"this process",
			"main's manager",
			"unlink, worker client",
			"unlink, main's client",
			"another process",
			"control",
		] as const;
		const titles: Record<(typeof forms)[number], string> = {
			"this process":
				"keeps a session deleted in this process deleted when its manager appends, and tells the manager",
			"main's manager":
				"keeps a session deleted in this process deleted when a manager on main's client appends, and ends that manager",
			"unlink, worker client":
				"writes a session file a plain unlink removed again when its worker manager appends, and keeps the manager",
			"unlink, main's client":
				"writes a session file a plain unlink removed again when a manager on main's client appends, and keeps it",
			"another process":
				"refuses another process's delete of a session a manager holds here, and writes its entries",
			control: "writes a manager's later entries when no one deleted its session (control)",
		};
		for (const form of forms) {
			it(`${titles[form]}`, async () => {
				const db = await cliDatabase(adapter, url ?? "");
				cleanups.push(async () => {
					await db[Symbol.asyncDispose]();
				});
				const tmp = TempDir.createSync("@storage-thread-manager-delete-");
				cleanups.push(() => tmp.removeSync());
				const thread = await startFaultThread(db.dsn);
				cleanups.push(() => thread.terminate());
				const main = client(thread, "main");
				const dir = tmp.path();
				const onMain = form === "main's manager" || form === "unlink, main's client";
				const sessions = onMain ? main : thread.client("worker");
				const manager = SessionManager.create(dir, `${dir}/sessions`, sessions);
				const errors: string[] = [];
				manager.onPersistenceError(error => errors.push(error.message));
				manager.appendMessage(userTurn("before the delete"));
				manager.appendMessage(createAssistantMessage("a reply before the delete"));
				await manager.flush();
				const file = manager.getSessionFile() ?? "";
				let deleted = "no delete";
				if (form === "this process" || form === "main's manager") {
					deleted = await outcome(main.deleteSessionWithArtifacts(file));
				} else if (form === "another process") deleted = await deleteInAnotherProcess(db.dsn, file);
				else if (form !== "control") deleted = await outcome(main.unlink(file));
				manager.appendMessage(userTurn("after the delete"));
				manager.appendMessage(createAssistantMessage("a reply after the delete"));
				const flushed = await outcome(manager.flush());
				const ended = manager.getSessionFile() === undefined;
				const closed = await outcome(manager.close());
				const exit = await main.drainAndRelease(EXIT_BOUND_MS);
				const text = await stored(main, file);
				const state =
					text === "absent"
						? "absent"
						: text.includes("a reply after the delete")
							? "later entries"
							: "earlier only";
				const seen = { row: "manager delete", form, deleted, flushed, ended, closed, errors, exit: exit.spool };
				console.log(JSON.stringify(seen));
				const held = "refused: the session is held by another omp process";
				const refusal = deleted.includes("is held by another omp process now") ? held : deleted;
				expect({ deleted: refusal, stored: state, ended, told: errors.length > 0 }).toEqual(
					{
						"this process": { deleted: "answered", stored: "absent", ended: true, told: true },
						"main's manager": { deleted: "answered", stored: "absent", ended: true, told: false },
						"another process": { deleted: held, stored: "later entries", ended: false, told: false },
						"unlink, worker client": { deleted: "answered", stored: "later entries", ended: false, told: true },
						"unlink, main's client": { deleted: "answered", stored: "later entries", ended: false, told: false },
						control: { deleted: "no delete", stored: "later entries", ended: false, told: false },
					}[form],
				);
			}, 90_000);
		}
	});
}
