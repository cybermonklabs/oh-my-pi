/**
 * A /move of a session whose journal holds records another writer appended (the previous process of a resumed
 * session, before or as it exits or crashes; a clone of the manager still writing the journal; a writer without the
 * lease). The move takes them in as a side branch, as every write does: they stay in the tree and in the journal,
 * and the active branch, the leaf and the conversation stay the live session's. That holds after the move too: a
 * branch view handed out before it does not grow, a rollback of the move keeps them in the journal it moves back,
 * and a state captured after it (a clone for a session transition, a switch's rollback) keeps the live leaf.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

const SESSION_MANAGER_MODULE = path.join(import.meta.dir, "../../src/session/session-manager.ts");
const SESSION_STORAGE_MODULE = path.join(import.meta.dir, "../../src/session/session-storage.ts");

function userTurn(content: string) {
	return { role: "user" as const, content, timestamp: Date.now() };
}

/** Each message's text and each custom record's type, in order. */
function marksOf(entries: readonly unknown[]): string[] {
	return entries.flatMap(entry => {
		const e = entry as { type?: string; customType?: string; message?: { content?: unknown } };
		if (e.type === "message" && typeof e.message?.content === "string") return [e.message.content];
		if (e.type === "custom" && e.customType) return [`custom:${e.customType}`];
		return [];
	});
}

function conversationOf(manager: SessionManager): string[] {
	return manager.buildSessionContext().messages.flatMap(message => {
		const m = message as { content?: unknown };
		return typeof m.content === "string" ? [m.content] : [];
	});
}

async function journalOf(file: string): Promise<{ cwd: string | undefined; marks: string[] }> {
	const records = (await Bun.file(file).text())
		.split("\n")
		.filter(line => line.trim().length > 0)
		.map(line => JSON.parse(line) as { type?: string; cwd?: string });
	return { cwd: records.find(record => record.type === "session")?.cwd, marks: marksOf(records) };
}

function open(file: string): Promise<SessionManager> {
	return SessionManager.open(file, path.dirname(file), new FileSessionStorage(), {
		suppressBreadcrumb: true,
		throwIfMissing: true,
	});
}

/** A session in `<root>/a` (cwd `root`) holding one turn, MARK_A_ROOT. */
async function createSession(root: string): Promise<string> {
	const dir = path.join(root, "a");
	fs.mkdirSync(dir, { recursive: true });
	const creator = SessionManager.create(root, dir, new FileSessionStorage());
	await creator.ensureOnDisk();
	creator.appendMessage(userTurn("MARK_A_ROOT"));
	await creator.flush();
	const file = creator.getSessionFile();
	if (!file) throw new Error("Expected a journal");
	await creator.close();
	return file;
}

/** Open the session for writing, as an agent loop does. */
async function openForWriting(file: string): Promise<SessionManager> {
	const manager = await open(file);
	manager.claimForWriting();
	return manager;
}

/** Append one turn to `file` as another writer does, parented at the journal's last record. */
async function appendForeign(file: string, content: string, id = "c0ffee01"): Promise<void> {
	const lines = (await Bun.file(file).text()).trimEnd().split("\n");
	const last = JSON.parse(lines.at(-1) ?? "{}") as { id?: string };
	const record = {
		type: "message",
		id,
		parentId: last.id ?? null,
		timestamp: new Date().toISOString(),
		message: userTurn(content),
	};
	await fs.promises.appendFile(file, `${JSON.stringify(record)}\n`);
}

/** Move `manager` to `<root>/<name>-cwd`, its journal to `<root>/<name>`. */
async function move(manager: SessionManager, root: string, name: string): Promise<string> {
	const cwd = path.join(root, `${name}-cwd`);
	fs.mkdirSync(cwd, { recursive: true });
	await manager.moveTo(cwd, path.join(root, name));
	return manager.getSessionFile()!;
}

describe("a /move of a journal another writer appended to", () => {
	it("keeps the record in the tree and the journal, off the active branch, and the next turn follows the live leaf", async () => {
		using dir = TempDir.createSync("@omp-move-foreign-");
		const file = await createSession(dir.path());
		const manager = await openForWriting(file);
		await appendForeign(file, "MARK_FOREIGN");
		const leaf = manager.getLeafId();

		const moved = await move(manager, dir.path(), "moved");
		const after = {
			entries: marksOf(manager.getEntries()),
			branch: marksOf(manager.getBranch()),
			leafKept: manager.getLeafId() === leaf,
			conversation: conversationOf(manager),
			journal: (await journalOf(moved)).marks,
			sourceGone: !fs.existsSync(file),
		};
		manager.appendMessage(userTurn("MARK_NEXT"));
		await manager.flush();
		const next = manager.getEntries().at(-1)!;
		const nextParent = marksOf(manager.getEntries().filter(entry => entry.id === next.parentId));
		await manager.close();

		expect(after).toEqual({
			entries: ["MARK_A_ROOT", "MARK_FOREIGN"],
			branch: ["MARK_A_ROOT"],
			leafKept: true,
			conversation: ["MARK_A_ROOT"],
			journal: ["MARK_A_ROOT", "MARK_FOREIGN"],
			sourceGone: true,
		});
		expect(nextParent).toEqual(["MARK_A_ROOT"]);
	});

	it("leaves a branch view handed out before the move as it was", async () => {
		using dir = TempDir.createSync("@omp-move-foreign-view-");
		const file = await createSession(dir.path());
		const manager = await openForWriting(file);
		const view = manager.getBranchView();
		await appendForeign(file, "MARK_FOREIGN");

		await move(manager, dir.path(), "moved");
		const result = {
			entries: marksOf(manager.getEntries()),
			view: marksOf(view),
			branch: marksOf(manager.getBranch()),
		};
		await manager.close();

		expect(result).toEqual({
			entries: ["MARK_A_ROOT", "MARK_FOREIGN"],
			view: ["MARK_A_ROOT"],
			branch: ["MARK_A_ROOT"],
		});
	});

	it("leaves a branch view handed out before it the same array when another writer changed the journal's bytes but added no record", async () => {
		using dir = TempDir.createSync("@omp-move-foreign-none-");
		const file = await createSession(dir.path());
		const manager = await openForWriting(file);
		const view = manager.getBranchView();
		// Control: a move with nothing to take in leaves the view as it was.
		const first = await move(manager, dir.path(), "first");
		const afterPlainMove = manager.getBranchView() === view;
		// A blank line: the journal no longer measures what this manager wrote, so the move's rewrite reads it back
		// and takes in what it holds that is new, which is nothing.
		await fs.promises.appendFile(first, "\n");

		await move(manager, dir.path(), "second");
		const result = {
			afterPlainMove,
			sameView: manager.getBranchView() === view,
			entries: marksOf(manager.getEntries()),
			view: marksOf(view),
		};
		await manager.close();

		expect(result).toEqual({
			afterPlainMove: true,
			sameView: true,
			entries: ["MARK_A_ROOT"],
			view: ["MARK_A_ROOT"],
		});
	});

	it("detaches a branch view handed out before a rewrite at the first record it takes in, so the view holds none of them", async () => {
		using dir = TempDir.createSync("@omp-rewrite-foreign-view-");
		const file = await createSession(dir.path());
		const manager = await openForWriting(file);
		const view = manager.getBranchView();
		// Two records, each the child of the one before, the first a child of the live leaf: without a detach before
		// the first insert, each would be pushed onto the view.
		await appendForeign(file, "MARK_FOREIGN_1", "c0ffee01");
		await appendForeign(file, "MARK_FOREIGN_2", "c0ffee02");

		await manager.rewriteEntries();
		const result = {
			entries: marksOf(manager.getEntries()),
			view: marksOf(view),
			detached: manager.getBranchView() !== view,
			branch: marksOf(manager.getBranch()),
		};
		await manager.close();

		expect(result).toEqual({
			entries: ["MARK_A_ROOT", "MARK_FOREIGN_1", "MARK_FOREIGN_2"],
			view: ["MARK_A_ROOT"],
			detached: true,
			branch: ["MARK_A_ROOT"],
		});
	});

	it.each([
		{ when: "before the move, which takes it in", journal: "source" as const },
		{ when: "at the destination after the move, which the move back takes in", journal: "destination" as const },
	])("a rollback of the move keeps a record another writer appended $when", async ({ journal }) => {
		using dir = TempDir.createSync("@omp-move-foreign-rollback-");
		const file = await createSession(dir.path());
		const manager = await openForWriting(file);
		const cwd = manager.getCwd();
		const leaf = manager.getLeafId();
		const storageDirs = [...manager.getSessionStorageDirs()];
		if (journal === "source") await appendForeign(file, "MARK_FOREIGN");
		const snapshot = manager.captureState();

		const moved = await move(manager, dir.path(), "moved");
		if (journal === "destination") await appendForeign(moved, "MARK_FOREIGN");
		// Which move takes the record in: the move itself, or the move back.
		const beforeRollback = {
			takenInByTheMove: marksOf(manager.getEntries()).includes("MARK_FOREIGN"),
			destination: (await journalOf(moved)).marks,
		};
		await manager.rollbackMove(snapshot);
		const result = {
			backAtSource: manager.getSessionFile() === file,
			cwdRestored: manager.getCwd() === cwd,
			destinationGone: !fs.existsSync(moved),
			journal: await journalOf(file),
			entries: marksOf(manager.getEntries()),
			branch: marksOf(manager.getBranch()),
			leafKept: manager.getLeafId() === leaf,
			// The move remembered its destination among the session's storage directories; the rollback forgets it.
			storageDirs: manager.getSessionStorageDirs(),
		};
		await manager.close();
		const reopened = await open(file);
		const reopenedEntries = marksOf(reopened.getEntries());
		await reopened.close();

		expect(beforeRollback).toEqual({
			takenInByTheMove: journal === "source",
			destination: ["MARK_A_ROOT", "MARK_FOREIGN"],
		});
		expect(result).toEqual({
			backAtSource: true,
			cwdRestored: true,
			destinationGone: true,
			journal: { cwd, marks: ["MARK_A_ROOT", "MARK_FOREIGN"] },
			entries: ["MARK_A_ROOT", "MARK_FOREIGN"],
			branch: ["MARK_A_ROOT"],
			leafKept: true,
			storageDirs,
		});
		expect(reopenedEntries).toEqual(["MARK_A_ROOT", "MARK_FOREIGN"]);
	});

	it("a rollback of a later move keeps the live leaf, not the record an earlier move took in", async () => {
		using dir = TempDir.createSync("@omp-move-foreign-later-");
		const file = await createSession(dir.path());
		const manager = await openForWriting(file);
		const leaf = manager.getLeafId();
		await appendForeign(file, "MARK_FOREIGN");
		await move(manager, dir.path(), "first");
		expect(marksOf(manager.getEntries())).toEqual(["MARK_A_ROOT", "MARK_FOREIGN"]);
		const snapshot = manager.captureState();

		await move(manager, dir.path(), "second");
		await manager.rollbackMove(snapshot);
		const result = {
			branch: marksOf(manager.getBranch()),
			leafKept: manager.getLeafId() === leaf,
			conversation: conversationOf(manager),
		};
		await manager.close();

		expect(result).toEqual({ branch: ["MARK_A_ROOT"], leafKept: true, conversation: ["MARK_A_ROOT"] });
	});

	it("a clone taken after the move, as a session transition takes for a bash command still running, keeps the live leaf", async () => {
		using dir = TempDir.createSync("@omp-move-foreign-clone-");
		const file = await createSession(dir.path());
		const manager = await openForWriting(file);
		const leaf = manager.getLeafId();
		await appendForeign(file, "MARK_FOREIGN");
		await move(manager, dir.path(), "moved");
		expect(marksOf(manager.getEntries())).toEqual(["MARK_A_ROOT", "MARK_FOREIGN"]);

		const clone = manager.cloneCurrentSession();
		const cloned = { leafKept: clone.getLeafId() === leaf, branch: marksOf(clone.getBranch()) };
		clone.appendMessage(userTurn("MARK_BASH_RESULT"));
		await clone.flush();
		const appended = clone.getEntries().at(-1)!;
		const appendedParent = marksOf(clone.getEntries().filter(entry => entry.id === appended.parentId));
		await clone.close();
		await manager.close();

		expect(cloned).toEqual({ leafKept: true, branch: ["MARK_A_ROOT"] });
		expect(appendedParent).toEqual(["MARK_A_ROOT"]);
	});

	it("a state restored after the move, as a failed switch restores it, keeps the live leaf", async () => {
		using dir = TempDir.createSync("@omp-move-foreign-restore-");
		const file = await createSession(dir.path());
		const manager = await openForWriting(file);
		const leaf = manager.getLeafId();
		await appendForeign(file, "MARK_FOREIGN");
		await move(manager, dir.path(), "moved");

		manager.restoreState(manager.captureState());
		const result = {
			entries: marksOf(manager.getEntries()),
			branch: marksOf(manager.getBranch()),
			leafKept: manager.getLeafId() === leaf,
		};
		await manager.close();

		expect(result).toEqual({ entries: ["MARK_A_ROOT", "MARK_FOREIGN"], branch: ["MARK_A_ROOT"], leafKept: true });
	});
});

describe("a captured session state", () => {
	it("restores a leaf moved back with branch(), not the newest entry", async () => {
		using dir = TempDir.createSync("@omp-restore-leaf-");
		const file = await createSession(dir.path());
		const manager = await openForWriting(file);
		const root = manager.getLeafId()!;
		manager.appendMessage(userTurn("MARK_LATER"));
		await manager.flush();
		manager.branch(root);

		const clone = manager.cloneCurrentSession();
		const cloneLeaf = clone.getLeafId();
		await clone.close();
		manager.restoreState(manager.captureState());
		const restoredLeaf = manager.getLeafId();
		await manager.close();

		expect({ cloneLeaf, restoredLeaf }).toEqual({ cloneLeaf: root, restoredLeaf: root });
	});
});

describe("a resume taking over the journal its previous process held", () => {
	it.each([
		{ end: "exits", crash: false },
		{ end: "is killed after its last write", crash: true },
	])(
		"keeps that process's later turn and exit record off the branch when it $end before the /move",
		async ({ crash }) => {
			using dir = TempDir.createSync("@omp-move-previous-");
			const file = await createSession(dir.path());
			const script = path.join(dir.path(), "previous-process.ts");
			await Bun.write(
				script,
				[
					'import * as path from "node:path";',
					`import { SessionManager } from ${JSON.stringify(SESSION_MANAGER_MODULE)};`,
					`import { FileSessionStorage } from ${JSON.stringify(SESSION_STORAGE_MODULE)};`,
					"const file = process.argv[2];",
					"const manager = await SessionManager.open(file, path.dirname(file), new FileSessionStorage(), { suppressBreadcrumb: true, throwIfMissing: true });",
					'manager.appendMessage({ role: "user", content: "MARK_PREVIOUS_EARLY", timestamp: Date.now() });',
					"await manager.flush();",
					'const report = step => process.stdout.write(JSON.stringify({ step, owns: !manager.isOwnedElsewhere() }) + "\\n");',
					'report("holding");',
					"for await (const line of console) {",
					'	if (line === "write") {',
					'		manager.appendMessage({ role: "user", content: "MARK_PREVIOUS_LATE", timestamp: Date.now() });',
					'		manager.appendCustomEntry("session_exit", { reason: "dispose", kind: "normal", recordedAt: new Date().toISOString() });',
					"		await manager.flush();",
					'		report("written");',
					'	} else if (line === "exit") break;',
					"}",
					"await manager.close();",
				].join("\n"),
			);
			// The live environment, so the other process meets this test's session-owner leases.
			const child = Bun.spawn([process.execPath, script, file], {
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
				env: process.env,
			});
			const reader = child.stdout.getReader();
			let buffered = "";
			const nextReport = async (): Promise<unknown> => {
				let newline = buffered.indexOf("\n");
				while (newline === -1) {
					const { done, value } = await reader.read();
					if (done)
						throw new Error(`The previous process ended early: ${await new Response(child.stderr).text()}`);
					buffered += new TextDecoder().decode(value);
					newline = buffered.indexOf("\n");
				}
				const line = buffered.slice(0, newline);
				buffered = buffered.slice(newline + 1);
				return JSON.parse(line);
			};
			try {
				expect(await nextReport()).toEqual({ step: "holding", owns: true });
				// Resumed while the previous process holds the lease: the agent's claim is refused and retried at the
				// next write.
				const manager = await openForWriting(file);
				const sessionId = manager.getSessionId();
				const heldElsewhere = manager.isOwnedElsewhere();
				const leaf = manager.getLeafId();

				child.stdin.write("write\n");
				child.stdin.flush();
				expect(await nextReport()).toEqual({ step: "written", owns: true });
				if (crash) child.kill("SIGKILL");
				else child.stdin.write("exit\n");
				child.stdin.end();
				await child.exited;
				const ended = crash ? child.signalCode : child.exitCode;

				const moved = await move(manager, dir.path(), "moved");
				const result = {
					ended,
					heldElsewhere,
					ownsAfterMove: !manager.isOwnedElsewhere(),
					sameSession: manager.getSessionId() === sessionId,
					movedFile: path.relative(dir.path(), moved),
					entries: marksOf(manager.getEntries()),
					branch: marksOf(manager.getBranch()),
					leafKept: manager.getLeafId() === leaf,
					conversation: conversationOf(manager),
					journal: (await journalOf(moved)).marks,
				};
				await manager.close();

				const theirs = ["MARK_A_ROOT", "MARK_PREVIOUS_EARLY", "MARK_PREVIOUS_LATE", "custom:session_exit"];
				expect(result).toEqual({
					ended: crash ? "SIGKILL" : 0,
					heldElsewhere: true,
					ownsAfterMove: true,
					sameSession: true,
					movedFile: path.join("moved", path.basename(file)),
					entries: theirs,
					branch: ["MARK_A_ROOT", "MARK_PREVIOUS_EARLY"],
					leafKept: true,
					conversation: ["MARK_A_ROOT", "MARK_PREVIOUS_EARLY"],
					journal: theirs,
				});
			} finally {
				if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
				await child.exited;
			}
		},
		60_000,
	);
});
