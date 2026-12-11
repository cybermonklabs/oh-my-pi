import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { readSessionHeaderId } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	sessionJournalLiveness,
	tryAcquireSessionLease,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

const SESSION_MANAGER_MODULE = path.join(import.meta.dir, "../../src/session/session-manager.ts");

/** What the other process reports after each command. */
type OtherProcessState = { sessionFile: string; notices: SessionPersistenceNotice[] };

const OTHER_PROCESS_SCRIPT = `import { SessionManager } from ${JSON.stringify(SESSION_MANAGER_MODULE)};
const manager = await SessionManager.open(process.argv.at(-1), undefined, undefined, { suppressBreadcrumb: true });
const notices = [];
manager.onPersistenceNotice(notice => notices.push(notice));
const report = () => process.send({ sessionFile: manager.getSessionFile(), notices });
process.on("message", async command => {
	if (command === "close") {
		await manager.close();
		process.exit(0);
	} else if (command.startsWith("append ")) {
		manager.appendMessage({ role: "user", content: command.slice("append ".length), timestamp: Date.now() });
		await manager.flush();
	} else if (command === "rewrite") {
		await manager.rewriteEntries();
	}
	report();
});
report();`;

/**
 * A second omp-like process that resumes `sessionFile` (which writes nothing) and then runs one
 * command at a time: `append <text>`, `rewrite`, or `close`.
 */
async function resumeElsewhere(sessionFile: string) {
	let next = Promise.withResolvers<OtherProcessState>();
	// The live `process.env` (Bun.spawn defaults to the launch env), so the other process meets this
	// test's private session-owner leases.
	const child = Bun.spawn([process.execPath, "-e", OTHER_PROCESS_SCRIPT, sessionFile], {
		stderr: "pipe",
		env: process.env,
		ipc: state => next.resolve(state),
	});
	void child.exited.then(async () =>
		next.reject(new Error(`The other process exited: ${await new Response(child.stderr).text()}`)),
	);
	const run = (command?: string): Promise<OtherProcessState> => {
		next = Promise.withResolvers();
		if (command) child.send(command);
		return next.promise;
	};
	await run();
	return {
		run,
		/** `crash`: SIGKILL, so the dead process never releases its claim itself. */
		async close(crash = false): Promise<void> {
			if (crash) child.kill("SIGKILL");
			else child.send("close");
			await child.exited;
		},
	};
}

function userTurn(content: string) {
	return { role: "user" as const, content, timestamp: Date.now() };
}

function open(sessionFile: string): Promise<SessionManager> {
	return SessionManager.open(sessionFile, tempDir.path(), new FileSessionStorage(), { suppressBreadcrumb: true });
}

async function userTurnsIn(sessionFile: string): Promise<unknown[]> {
	return (await open(sessionFile))
		.getEntries()
		.flatMap(entry => (entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : []));
}

/** Resume `sessionFile` here, append one turn, and report where it saved and what it was told. */
async function resumeAndAppend(sessionFile: string) {
	const manager = await open(sessionFile);
	const notices: SessionPersistenceNotice[] = [];
	manager.onPersistenceNotice(notice => notices.push(notice));
	manager.appendMessage(userTurn("resumed here"));
	await manager.close();
	return { savedTo: manager.getSessionFile()!, notices };
}

async function createSession(): Promise<string> {
	const creator = SessionManager.create(tempDir.path(), tempDir.path(), new FileSessionStorage());
	await creator.ensureOnDisk();
	creator.appendMessage(userTurn("before"));
	await creator.close();
	return creator.getSessionFile()!;
}

/** Run `body` while another process that resumed `file` and appended "theirs" to it stays alive. */
async function whileOtherWrites(file: string, body: () => Promise<void>): Promise<void> {
	const other = await resumeElsewhere(file);
	try {
		await other.run("append theirs");
		await body();
	} finally {
		await other.close();
	}
}

setDefaultTimeout(30_000);
let tempDir: TempDir;
let original: string;
beforeEach(async () => {
	tempDir = TempDir.createSync("@omp-shared-session-file-");
	original = await createSession();
});
afterEach(() => tempDir.removeSync());

describe("SessionManager on a session file another omp process writes", () => {
	it("keeps the file with the process that wrote it first and moves the other to one sibling", async () => {
		const owner = await open(original);
		owner.appendMessage(userTurn("owner 1"));

		const other = await resumeElsewhere(original);
		let otherState: OtherProcessState;
		try {
			// Both append and both rewrite, interleaved.
			await other.run("append other 1");
			owner.appendMessage(userTurn("owner 2"));
			await other.run("rewrite");
			await owner.rewriteEntries();
			otherState = await other.run("append other 2");
			await owner.flush();
		} finally {
			await other.close();
		}

		const sibling = otherState.sessionFile;
		expect(owner.getSessionFile()).toBe(original);
		const journals = fs.readdirSync(tempDir.path()).filter(name => name.endsWith(".jsonl"));
		expect(journals.map(name => tempDir.join(name)).sort()).toEqual([original, sibling].sort());
		expect(otherState.notices).toEqual([{ reason: "open-elsewhere", from: original, to: sibling }]);
		await owner.close();
		// Neither process's entries leak into the other's file.
		expect(await userTurnsIn(original)).toEqual(["before", "owner 1", "owner 2"]);
		expect(await userTurnsIn(sibling)).toEqual(["before", "owner 1", "other 1", "other 2"]);
	});

	// `omp share`, `--export`, and `render` open a session the same way and never write it; a crashed
	// writer never releases its claim itself.
	it.each([false, true])(
		"hands the file to the next writer when the other process only opened it or crashed after writing (crash: %p)",
		async crashed => {
			const other = await resumeElsewhere(original);
			if (crashed) {
				await other.run("append other 1");
				await other.close(true);
			}
			try {
				expect(await resumeAndAppend(original)).toEqual({ savedTo: original, notices: [] });
			} finally {
				if (!crashed) await other.close();
			}
		},
	);

	it.each([
		["symlink", fs.symlinkSync],
		["hard link", fs.linkSync],
	] as const)("keeps the file with its owner when another process resumes it through a %s", async (kind, link) => {
		// Artifacts live beside the journal's real name.
		const artifactsDir = original.slice(0, -".jsonl".length);
		fs.mkdirSync(artifactsDir);
		fs.writeFileSync(path.join(artifactsDir, "1.bash.log"), "tool output");
		await whileOtherWrites(original, async () => {
			const alias = tempDir.join("alias.jsonl");
			link(original, alias);
			const { savedTo, notices } = await resumeAndAppend(alias);
			expect(notices).toEqual([{ reason: "open-elsewhere", from: alias, to: savedTo }]);
			expect(await userTurnsIn(savedTo)).toContain("resumed here");
			if (kind === "symlink") {
				// The owner's artifacts follow the session to the sibling.
				const copied = path.join(savedTo.slice(0, -".jsonl".length), "1.bash.log");
				expect(fs.readFileSync(copied, "utf8")).toBe("tool output");
			}
		});
		// The owner's journal holds only the owner's turns.
		expect(await userTurnsIn(original)).toEqual(["before", "theirs"]);
	});

	it("moves onto another session under the same name only once no other process writes it", async () => {
		const dstDir = tempDir.join("dst");
		const target = path.join(dstDir, path.basename(original));
		fs.mkdirSync(dstDir);
		fs.renameSync(await createSession(), target);
		const replacedId = (await readSessionHeaderId(target))!;
		const ours = await open(original);
		await whileOtherWrites(target, async () => {
			const [targetBefore, sourceBefore] = [fs.readFileSync(target, "utf8"), fs.readFileSync(original, "utf8")];
			await expect(ours.moveTo(tempDir.path(), dstDir)).rejects.toThrow(/writes the session there/);
			expect(ours.getSessionFile()).toBe(original);
			expect(fs.readFileSync(target, "utf8")).toBe(targetBefore);
			expect(fs.readFileSync(original, "utf8")).toBe(sourceBefore);
		});
		await ours.moveTo(tempDir.path(), dstDir);
		expect(ours.getSessionFile()).toBe(target);
		expect(await readSessionHeaderId(target)).toBe(ours.getSessionId());
		await ours.close();
		// The destination's lease was held only while the move ran.
		const probe = tryAcquireSessionLease(replacedId);
		probe?.release();
		expect(probe).not.toBeNull();
	});

	// Also covers moving a copy of this session: both fail this session's own lease.
	it("refuses changing the cwd of a session another process writes, though the file stays put", async () => {
		const ours = await open(original);
		await whileOtherWrites(original, async () => {
			const before = fs.readFileSync(original, "utf8");
			await expect(ours.moveTo(tempDir.join("elsewhere"), tempDir.path())).rejects.toThrow(/writes it\./);
			expect(fs.readFileSync(original, "utf8")).toBe(before);
		}).finally(() => ours.close());
	});

	it("neither moves nor appends into another live session moved onto the path after this manager opened it", async () => {
		const dstDir = tempDir.join("dst");
		// Opened, not yet written: this manager holds no lease.
		const ours = await open(original);
		const notices: SessionPersistenceNotice[] = [];
		ours.onPersistenceNotice(notice => notices.push(notice));
		fs.renameSync(await createSession(), original);
		await whileOtherWrites(original, async () => {
			const before = fs.readFileSync(original, "utf8");
			await expect(ours.moveTo(tempDir.path(), dstDir)).rejects.toThrow(/holds a different session/);
			expect(fs.readFileSync(original, "utf8")).toBe(before);
			expect(fs.existsSync(dstDir)).toBe(false);

			ours.appendMessage(userTurn("ours"));
			await ours.flush();
			expect(notices.map(n => n.reason)).toEqual(["open-elsewhere"]);
			expect(await userTurnsIn(original)).not.toContain("ours");
		}).finally(() => ours.close());
	});
});

describe("SessionManager on a session file this process already writes", () => {
	it("moves a second manager in this process off the journal the first one writes", async () => {
		const owner = await SessionManager.open(original, tempDir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		owner.appendMessage(userTurn("owner 1"));
		await owner.flush();
		// What reviving a session this process already runs does: reopen the
		// same journal here and write through it.
		const second = await SessionManager.open(original, tempDir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		const notices: SessionPersistenceNotice[] = [];
		second.onPersistenceNotice(notice => notices.push(notice));
		second.appendMessage(userTurn("second 1"));
		await second.flush();
		const sibling = second.getSessionFile();
		if (!sibling) throw new Error("Expected the second manager to save somewhere");
		owner.appendMessage(userTurn("owner 2"));
		await owner.flush();
		await second.close();
		await owner.close();

		expect(owner.getSessionFile()).toBe(original);
		expect(sibling).not.toBe(original);
		expect(notices).toEqual([{ reason: "open-elsewhere", from: original, to: sibling }]);
		expect(await userTurnsIn(original)).toEqual(["before", "owner 1", "owner 2"]);
		expect(await userTurnsIn(sibling)).toContain("second 1");
	}, 30_000);
});

describe("SessionManager.cloneCurrentSession hands one journal over", () => {
	it("keeps the journal live for the clone after the host moves to another session", async () => {
		const elsewhere = await createSession();
		const host = await SessionManager.open(original, tempDir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		host.appendMessage(userTurn("host 1"));
		await host.flush();
		expect(sessionJournalLiveness(original)).toBe("here");

		// What BashRunner.beginSessionTransition does: clone the manager, then
		// move the host to another session, leaving the clone on this journal.
		const clone = host.cloneCurrentSession();
		await host.setSessionFile(elsewhere);
		expect(sessionJournalLiveness(original)).toBe("here");

		// Still one writer to the rest of the process: a revive is refused.
		const reviver = await SessionManager.open(original, tempDir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		reviver.appendMessage(userTurn("revived"));
		await reviver.flush();
		expect(reviver.getSessionFile()).not.toBe(original);
		await reviver.close();

		clone.appendMessage(userTurn("detached bash result"));
		await clone.flush();
		expect(await userTurnsIn(original)).toEqual(["before", "host 1", "detached bash result"]);

		await clone.close();
		expect(sessionJournalLiveness(original)).toBe("free");
		await host.close();
	}, 30_000);

	it("keeps the journal live for the host after the clone closes", async () => {
		const host = await SessionManager.open(original, tempDir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		host.appendMessage(userTurn("host 1"));
		await host.flush();

		// A branch or rewind clones and drops the clone while the host runs on.
		const clone = host.cloneCurrentSession();
		await clone.close();
		expect(sessionJournalLiveness(original)).toBe("here");

		const reviver = await SessionManager.open(original, tempDir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		reviver.appendMessage(userTurn("revived"));
		await reviver.flush();
		expect(reviver.getSessionFile()).not.toBe(original);
		await reviver.close();

		host.appendMessage(userTurn("host 2"));
		await host.flush();
		expect(host.getSessionFile()).toBe(original);
		expect(await userTurnsIn(original)).toEqual(["before", "host 1", "host 2"]);

		await host.close();
		expect(sessionJournalLiveness(original)).toBe("free");
	}, 30_000);
});

describe("SessionManager resumes the journal it handed to a clone", () => {
	it("keeps a session resumed while its own detached bash still runs in its own journal", async () => {
		const host = await SessionManager.open(original, tempDir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		host.appendMessage(userTurn("host 1"));
		await host.flush();
		const originalId = host.getSessionId();

		// The user path: a bash command is in flight, so
		// BashRunner.beginSessionTransition clones the manager; `/new` then moves
		// the host to a fresh session; the user resumes the session they were in
		// before that command finishes.
		const detached = host.cloneCurrentSession();
		await host.newSession();
		expect(host.getSessionFile()).not.toBe(original);

		const notices: SessionPersistenceNotice[] = [];
		host.onPersistenceNotice(notice => notices.push(notice));
		await host.setSessionFile(original);
		host.appendMessage(userTurn("after resume"));
		await host.flush();

		// The conversation the person is looking at, with its id unchanged.
		expect(host.getSessionFile()).toBe(original);
		expect(host.getSessionId()).toBe(originalId);
		expect(notices).toEqual([]);
		expect(await userTurnsIn(original)).toEqual(["before", "host 1", "after resume"]);

		detached.appendMessage(userTurn("detached bash result"));
		await detached.flush();
		expect(await userTurnsIn(original)).toEqual(["before", "host 1", "after resume", "detached bash result"]);

		await detached.close();
		expect(sessionJournalLiveness(original)).toBe("here");
		await host.close();
		expect(sessionJournalLiveness(original)).toBe("free");
	}, 30_000);

	it("is still refused when another manager in this process took the journal over meanwhile", async () => {
		const host = await SessionManager.open(original, tempDir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		host.appendMessage(userTurn("host 1"));
		await host.flush();

		const detached = host.cloneCurrentSession();
		await host.newSession();
		// The detached work finishes and lets the journal go, and something else
		// in this process legitimately takes the transcript over.
		await detached.close();
		const other = await SessionManager.open(original, tempDir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		other.appendMessage(userTurn("other writer"));
		await other.flush();
		expect(other.getSessionFile()).toBe(original);

		// The memory of the hand-over must not admit the host beside that writer.
		await host.setSessionFile(original);
		host.appendMessage(userTurn("host 2"));
		await host.flush();
		expect(host.getSessionFile()).not.toBe(original);
		expect(await userTurnsIn(original)).toEqual(["before", "host 1", "other writer"]);

		await other.close();
		await host.close();
	}, 30_000);

	it("is still refused when another omp process took the journal over meanwhile", async () => {
		const host = await SessionManager.open(original, tempDir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		host.appendMessage(userTurn("host 1"));
		await host.flush();

		const detached = host.cloneCurrentSession();
		await host.newSession();
		await detached.close();

		const other = await resumeElsewhere(original);
		try {
			await other.run("append theirs");
			await host.setSessionFile(original);
			host.appendMessage(userTurn("host 2"));
			await host.flush();
			expect(host.getSessionFile()).not.toBe(original);
			expect(await userTurnsIn(original)).not.toContain("host 2");
		} finally {
			await other.close();
			await host.close();
		}
	}, 30_000);
});
