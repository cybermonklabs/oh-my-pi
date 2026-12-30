/**
 * A store refusal that reaches the user names the journal it refused where the user reads it. The persistence
 * warning cuts its detail at {@link TRUNCATE_LENGTHS.LINE} cells, and a default session path is longer than that:
 * the publish-gate refusal ({@link SessionLockError}) and the removed-journal refusal ({@link SessionFileRetiredError})
 * lead with the journal's file name, and the warning keeps the file name of any failure that carries a journal path
 * in front of its cut.
 */
import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { formatPersistenceFailure } from "@oh-my-pi/pi-coding-agent/modes/persistence-failure";
import { registerRpcPersistenceSurface } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	SessionFileRetiredError,
	SessionLockError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";

const SESSION_ID = "01a2c472-2f2b-7565-a475-aa6f79af72fc";
const BASENAME = `2026-12-30T00-55-47-243Z_${SESSION_ID}.jsonl`;

// The default session directory shapes, <home>/.omp/agent/sessions/--<cwd>--/; the short one is the control.
const DIRS = {
	short: "/tmp/s",
	defaultLinux: "/home/sami/.omp/agent/sessions/--home-sami-src-oh-my-pi--",
	defaultMac: "/Users/sami/.omp/agent/sessions/--Users-sami-Code-project--",
} as const;

for (const [shape, dir] of Object.entries(DIRS)) {
	for (const kind of ["gate", "name"] as const) {
		it(`the persistence warning names the journal of a ${kind} refusal (${shape} directory)`, () => {
			const journal = `${dir}/${BASENAME}`;
			const error =
				kind === "gate"
					? new SessionLockError(journal, "another writer holds the publish lock")
					: new SessionFileRetiredError(journal);
			const line = formatPersistenceFailure(error);
			const facts = { kind, shape, pathLength: journal.length, line, message: error.message };
			expect(
				{
					sessionIdShown: line.includes(SESSION_ID),
					nameBeforeDirectory: error.message.indexOf(BASENAME) < error.message.indexOf(dir),
					fullPathFollows: error.message.includes(journal),
				},
				JSON.stringify(facts),
			).toEqual({ sessionIdShown: true, nameBeforeDirectory: true, fullPathFollows: true });
		});
	}
}

it("the persistence warning keeps the file name of a failure whose message does not lead with it", () => {
	// A file system failure carries the journal's path beside a message that names it late or not at all: the
	// warning still says which transcript failed, whatever the directory's length.
	const journal = `${DIRS.defaultLinux}/${BASENAME}`;
	const late = Object.assign(new Error(`EACCES: permission denied, open '${journal}'`), {
		code: "EACCES",
		path: journal,
	});
	const unnamed = Object.assign(new Error("ENOSPC: no space left on device, write"), {
		code: "ENOSPC",
		path: journal,
	});
	const lines = [formatPersistenceFailure(late), formatPersistenceFailure(unnamed)];
	expect(
		lines.map(line => line.includes(SESSION_ID)),
		JSON.stringify(lines),
	).toEqual([true, true]);
});

/** A manager back on its first journal after a rolled-back `/new`, and the bytes the abandoned journal holds. */
async function abandoned(dir: string, storage: FileSessionStorage) {
	const manager = SessionManager.create(dir, dir, storage, { suppressBreadcrumb: true });
	manager.appendMessage({ role: "user", content: "ORIGINAL-TRANSCRIPT", timestamp: Date.now() });
	await manager.ensureOnDisk();
	await manager.flush();
	const original = manager.getSessionFile();
	const snapshot = manager.captureRestorableState();
	await manager.newSession();
	const candidate = manager.getSessionFile();
	if (!original || !candidate || candidate === original) throw new Error("expected two journals");
	manager.appendMessage({ role: "user", content: "CANDIDATE-TRANSCRIPT", timestamp: Date.now() });
	await manager.ensureOnDisk();
	await manager.flush();
	const wrote = fs.readFileSync(candidate, "utf8");
	manager.restoreState(snapshot);
	return { manager, wrote };
}

function stored(file: string): string | null {
	return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
}

for (const length of ["short", "long"] as const) {
	it(`the publish-gate refusal a writer meets names the ${length} journal where the user reads it`, async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "stranded-refusal-name-"));
		const dir =
			length === "short"
				? root
				: path.join(
						root,
						"workspace-with-a-long-project-name",
						"packages",
						"application-with-a-long-component-name",
					);
		fs.mkdirSync(dir, { recursive: true });
		const candidate = path.join(dir, "journal-being-appended.jsonl");
		const storage = new FileSessionStorage();
		const { manager, wrote } = await abandoned(dir, storage);
		storage.writeTextSync(candidate, wrote);
		await manager.setSessionFile(candidate);
		const notices: string[] = [];
		const unsubscribe = registerRpcPersistenceSurface({ sessionManager: manager }, frame => {
			if ("message" in frame && typeof frame.message === "string") notices.push(frame.message);
		});
		try {
			let reached = 0;
			// The append meets the publish gate while a rewrite of the journal holds it.
			storage.replaceSessionFileSync(candidate, `${candidate}.unused`, () => {
				reached++;
				manager.appendMessage({ role: "user", content: "REFUSED-APPEND", timestamp: Date.now() });
				return false;
			});
			const refused = manager.getPersistenceFailure();
			const emitted = refused ? formatPersistenceFailure(refused) : "no refusal";
			const facts = { reached, refused: refused?.message, emitted, notices, length: candidate.length };
			expect(
				{
					reached,
					gate: refused instanceof SessionLockError,
					unchanged: stored(candidate) === wrote,
					reported: notices.length === 1 && notices[0] === emitted,
					named: emitted.includes(path.basename(candidate)),
				},
				JSON.stringify(facts),
			).toEqual({ reached: 1, gate: true, unchanged: true, reported: true, named: true });
		} finally {
			unsubscribe();
			await manager.close().catch(() => undefined);
			fs.rmSync(root, { recursive: true, force: true });
		}
	}, 30_000);
}
