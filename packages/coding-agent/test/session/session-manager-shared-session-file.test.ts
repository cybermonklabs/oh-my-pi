<<<<<<< HEAD
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
||||||| 571236a1085b
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
=======
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout, vi } from "bun:test";
>>>>>>> 0937feb22ad2
import * as fs from "node:fs";
import * as path from "node:path";
import { readSessionHeaderId } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
<<<<<<< HEAD
import { FileSessionStorage, tryAcquireSessionLease } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { IsolatedDaemon } from "../fixtures/daemon-harness";
||||||| 571236a1085b
import { FileSessionStorage, tryAcquireSessionLease } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
=======
import {
	FileSessionStorage,
	sessionJournalLiveness,
	type SessionStorage,
	tryAcquireSessionLease,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import type { SQL } from "bun";
import { installFullDisk, RefusingSqlClient } from "../helpers/refusing-session-stores";
import { generateSession } from "./resume-tail-fixture";
import { LEASE_BACKENDS, openLeaseDb, reserveWrapped, STILL, until } from "./sql-session-lease-fixture";
>>>>>>> 0937feb22ad2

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
let daemon: IsolatedDaemon;
beforeAll(async () => {
	daemon = await IsolatedDaemon.running();
});
afterAll(() => daemon.dispose());
let tempDir: TempDir;
let original: string;
beforeEach(async () => {
	tempDir = TempDir.createSync("omp-shared-session-file-");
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

/**
 * The stores a handed journal is saved on. `content` is what one holds of `file`, as another reader finds it. `refuse`
 * has it take no write, as a full disk or a database that is away does, until the function it returns is called.
 */
interface JournalStore extends AsyncDisposable {
	storage: SessionStorage;
	content(file: string): Promise<string>;
	refuse(): () => void;
}
const JOURNAL_STORES: Array<{ name: string; missing: boolean; open(dir: TempDir): Promise<JournalStore> }> = [
	{
		name: "file",
		missing: false,
		open: async dir => ({
			storage: new FileSessionStorage(),
			content: file => Bun.file(file).text(),
			refuse: () => {
				const disk = installFullDisk(file => file.startsWith(dir.path()));
				return () => {
					disk.full = false;
				};
			},
			[Symbol.asyncDispose]: async () => {
				vi.restoreAllMocks();
			},
		}),
	},
	...LEASE_BACKENDS.map(({ adapter, url }) => ({
		name: adapter,
		missing: !url,
		open: async () => {
			const db = await openLeaseDb(adapter, url ?? "");
			let link: RefusingSqlClient | undefined;
			return {
				storage: await db.open({
					lease: STILL,
					wrap: client => {
						const refusing = new RefusingSqlClient(client as InstanceType<typeof SQL>);
						link = refusing;
						return Object.assign(
							refusing,
							reserveWrapped(client, connection => ({
								unsafe: (query, values) => refusing.unsafe(query, values, connection),
							})),
						);
					},
				}),
				content: async (file: string) => (await db.row(file))?.content ?? "",
				refuse: () => {
					if (link) link.refusal = "connection";
					return () => {
						if (link) link.refusal = undefined;
					};
				},
				[Symbol.asyncDispose]: () => db[Symbol.asyncDispose](),
			};
		},
	})),
];

/** What a detached command's end appends to its copy, the one thing BashRunner writes there. */
const commandOutput = {
	role: "bashExecution" as const,
	command: "sleep 60; echo done",
	output: "the command's output",
	exitCode: 0,
	cancelled: false,
	truncated: false,
	timestamp: 1,
};
const MADE_UP_SECRET = "made-up-value-9f31c7d2e5";
const times = (content: string, text: string): number => content.split(text).length - 1;

/** Counts the whole bodies handed to `storage` until the count is taken. */
function countWholeWrites(storage: SessionStorage): () => number {
	const spies = (["writeLinesAtomic", "writeLinesSync", "writeTextAtomic", "writeTextSync"] as const)
		.filter(method => storage[method] !== undefined)
		.map(method => vi.spyOn(storage, method));
	const calls = () => spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0);
	const before = calls();
	return () => {
		const count = calls() - before;
		vi.restoreAllMocks();
		return count;
	};
}

for (const { name, missing, open } of JOURNAL_STORES) {
	/** How many reads of a copy a write of the host can cross. A file is read again synchronously after the first. */
	const crossable = name === "file" ? 1 : 3;
	describe.skipIf(missing)(`a copy that saves a command's output late (${name})`, () => {
		/** A stored session of two turns, and what `/new` during a running command does: the copy, and the host elsewhere. */
		async function handOver(options: { before?: (host: SessionManager) => Promise<void> } = {}) {
			await using acquired = new AsyncDisposableStack();
			const dir = acquired.adopt(TempDir.createSync("@omp-late-copy-"), created => created.removeSync());
			const store = acquired.use(await open(dir));
			// A session of one project that a user opened from another and kept there (`switchSession` with
			// `preserveLocalCwd`): its journal records the first, and coming back to it later takes that one.
			const [recorded, running] = [dir.join("recorded-project"), dir.join("running-project")];
			fs.mkdirSync(running);
			await Bun.write(path.join(recorded, ".omp", "secrets.yml"), `- type: plain\n  content: ${MADE_UP_SECRET}\n`);
			const host = acquired.adopt(
				SessionManager.create(recorded, dir.join("sessions"), store.storage, { suppressBreadcrumb: true }),
				manager => manager.close().catch(() => undefined),
			);
			host.setStoreMasking({ enabled: () => true, agentDir: dir.path() });
			host.setCwdWithoutRelocation(running);
			const edited = host.appendMessage(userTurn(`first: OLD ${MADE_UP_SECRET}`));
			const other = host.appendMessage(userTurn("second: untouched"));
			await host.setSessionName("the old title", "user");
			await host.ensureOnDisk();
			await host.flush();
			const file = host.getSessionFile() ?? "";
			await options.before?.(host);
			const copy = acquired.adopt(host.cloneCurrentSession(), manager => manager.close().catch(() => undefined));
			const resources = acquired.move();
			return {
				dir,
				host,
				copy,
				file,
				edited,
				other,
				storage: store.storage,
				content: () => store.content(file),
				refuse: () => store.refuse(),
				/** The host comes back to the journal its copy still writes. */
				async comeBack() {
					await host.newSession();
					await host.setSessionFile(file);
				},
				/** Change a stored turn in place, as pruning and dropped images do. */
				async edit(id: string, text: string) {
					host.updateEntryBody(id, entry => {
						if (entry.type === "message" && entry.message.role === "user") entry.message.content = text;
					});
					await host.rewriteEntries();
				},
				async lateSave() {
					copy.appendMessage(commandOutput);
					await copy.close();
				},
				/** The command ends while the store takes no write: the close of its copy keeps the output for a later send. */
				async lateSaveRefused() {
					const accept = store.refuse();
					copy.appendMessage(commandOutput);
					await expect(copy.close()).rejects.toThrow();
					expect(copy.holdsTranscript()).toBe(true);
					accept();
				},
				[Symbol.asyncDispose]: () => resources.disposeAsync(),
			};
		}

		for (const [length, text] of [
			["the same length", `first: NEW ${"x".repeat(MADE_UP_SECRET.length)}`],
			["another length", "first: NEW and longer than it was, so that the file's size moves"],
		] as const) {
			it(`keeps the host's later edit of ${length}, writes nothing whole, and the host goes on from there`, async () => {
				await using late = await handOver();
				await late.comeBack();
				await late.edit(late.edited, text);
				late.host.appendMessage(userTurn("the host goes on"));
				await late.host.flush();
				const wholeWrites = countWholeWrites(late.storage);
				await late.lateSave();
				const whole = wholeWrites();
				const saved = await late.content();
				const right = { edit: times(saved, "first: NEW"), output: times(saved, "the command's output") };

				late.host.appendMessage(userTurn("after the late save"));
				await late.host.close();
				const reopened = await SessionManager.open(late.file, late.dir.join("sessions"), late.storage, {
					suppressBreadcrumb: true,
				});
				const turns = reopened
					.getEntries()
					.flatMap(entry => (entry.type === "message" ? [entry.message] : []))
					.map(message =>
						message.role === "bashExecution" ? message.output : (message as { content: string }).content,
					);
				await reopened.close();
				expect({ right, wholeWrites: whole, first: turns[0]?.slice(0, 10), rest: turns.slice(1).sort() }).toEqual({
					right: { edit: 1, output: 1 },
					wholeWrites: 0,
					first: "first: NEW",
					rest: ["after the late save", "second: untouched", "the command's output", "the host goes on"],
				});
			}, 30_000);
		}

		for (const owed of [false, true]) {
			it(`keeps a secret masked that only the host's present project names${owed ? ", also where the host owed an edit when the copy was made" : ""}`, async () => {
				await using late = await handOver({
					before: async host => {
						await host.setSessionName(`about ${MADE_UP_SECRET}`, "user");
						await host.flush();
						if (owed) await oweEdit(host, "second: edited before the copy was made");
					},
				});
				const plain = times(await late.content(), MADE_UP_SECRET) > 0;
				await late.comeBack();
				await late.host.rewriteEntries();
				late.host.appendMessage(userTurn("the host goes on"));
				await late.host.flush();
				const masked = times(await late.content(), MADE_UP_SECRET);
				await late.lateSave();
				const content = await late.content();
				expect({
					plain,
					masked,
					after: times(content, MADE_UP_SECRET),
					first: times(content, '"content":"first: OLD [REDACTED'),
					goesOn: times(content, "the host goes on"),
					output: times(content, "the command's output"),
					edit: times(content, "second: edited before the copy was made"),
				}).toEqual({ plain: true, masked: 0, after: 0, first: 1, goesOn: 1, output: 1, edit: owed ? 1 : 0 });
			}, 30_000);
		}

		it("keeps a secret masked that only the host's present project names when the store was away for the copy's save", async () => {
			await using late = await handOver();
			const plain = await late.content();
			await late.comeBack();
			await late.lateSaveRefused();
			// The masked file has the length of the plain one, by which the refused close would take it for the file it left.
			const marker = late.host.storeMask()?.maskText(MADE_UP_SECRET) ?? "";
			const before = "first: OLD ".length + MADE_UP_SECRET.length - marker.length;
			await late.edit(late.edited, `${"first: OLD ".slice(0, before)}${MADE_UP_SECRET}`);
			const masked = await late.content();
			await late.host.close();
			const content = await late.content();
			expect({
				length: masked.length - plain.length,
				plain: [plain, masked, content].map(text => times(text, MADE_UP_SECRET)),
				output: times(content, "the command's output"),
				held: late.copy.holdsTranscript(),
			}).toEqual({ length: 0, plain: [1, 0, 0], output: 1, held: false });
		}, 30_000);

		for (const [what, text] of [
			["an edit of the same length", `first: NEW ${"x".repeat(MADE_UP_SECRET.length)}`],
			["an edit of another length", "first: NEW and longer than it was, so that the file's size moves"],
			["new turns alone", undefined],
			["nothing", undefined],
		] as const) {
			it(`stores the output once, and nothing whole, when the store was away for the copy's save and the host stored ${what} since`, async () => {
				await using late = await handOver();
				await late.comeBack();
				await late.lateSaveRefused();
				if (text) await late.edit(late.edited, text);
				if (what !== "nothing") late.host.appendMessage(userTurn("the host goes on"));
				await late.host.flush();
				// The host's appends sent the held copy too; its close sends what still waits.
				const wholeWrites = countWholeWrites(late.storage);
				await late.host.close();
				const whole = wholeWrites();
				const content = await late.content();
				expect({
					whole,
					edit: times(content, "first: NEW"),
					old: times(content, "first: OLD"),
					goesOn: times(content, "the host goes on"),
					output: times(content, "the command's output"),
					held: late.copy.holdsTranscript(),
				}).toEqual({
					whole: 0,
					edit: text ? 1 : 0,
					old: text ? 0 : 1,
					goesOn: what === "nothing" ? 0 : 1,
					output: 1,
					held: false,
				});
			}, 30_000);
		}

		for (const [what, reads, closes] of [
			["cross two reads of the held copy's send", 2, false],
			["cross every read of the held copy's send, which the host's close joins", 3, true],
		] as const) {
			const crossings = Math.min(reads, crossable);
			it(`stores the output once where the host's writes ${what}`, async () => {
				await using late = await handOver();
				await late.comeBack();
				await late.lateSaveRefused();
				const readChunks = late.storage.readChunks?.bind(late.storage) as (
					...args: unknown[]
				) => AsyncIterable<Uint8Array>;
				const crossed: string[] = [];
				let closing: Promise<void> | undefined;
				const reads = vi.spyOn(late.storage, "readChunks").mockImplementation(async function* (...args: unknown[]) {
					yield* readChunks(...args);
					if (args[0] !== late.file || crossed.length === crossings) return;
					crossed.push(`crossed ${crossed.length + 1}.`);
					late.host.appendMessage(userTurn(crossed.at(-1) ?? ""));
					await late.host.flush();
					if (!closes || crossed.length < crossings) return;
					closing = late.host.close();
					// A close that joined this send waits for it, so the read goes on after a while.
					await Promise.race([closing, Bun.sleep(500)]);
				} as typeof late.storage.readChunks & {});
				late.host.appendMessage(userTurn("the host goes on"));
				await until(() => closing !== undefined || !late.copy.holdsTranscript(), 10_000, {
					what: "the send of the held copy",
				});
				await closing;
				reads.mockRestore();
				await late.storage.drain();
				const content = await late.content();
				expect({
					crossed: crossed.map(text => times(content, text)),
					goesOn: times(content, "the host goes on"),
					output: times(content, "the command's output"),
					held: late.copy.holdsTranscript(),
				}).toEqual({
					crossed: Array.from({ length: crossings }, () => 1),
					goesOn: 1,
					output: 1,
					held: false,
				});
			}, 30_000);
		}

		for (const held of [false, true]) {
			it(`takes its transcript to no other file where the host writes whole during each read of its ${held ? "held copy's send" : "close"}`, async () => {
				await using late = await handOver();
				const plain = times(await late.content(), MADE_UP_SECRET) > 0;
				await late.comeBack();
				await late.host.rewriteEntries();
				if (held) await late.lateSaveRefused();
				const readChunks = late.storage.readChunks?.bind(late.storage) as (
					...args: unknown[]
				) => AsyncIterable<Uint8Array>;
				let crossed = 0;
				let writing = false;
				const reads = vi.spyOn(late.storage, "readChunks").mockImplementation(async function* (...args: unknown[]) {
					let cross = args[0] === late.file && !writing;
					for await (const chunk of readChunks(...args)) {
						if (cross) {
							cross = false;
							writing = true;
							crossed++;
							await late.edit(late.other, `second: ${"x".repeat(crossed)}`);
							writing = false;
						}
						yield chunk;
					}
				} as typeof late.storage.readChunks & {});
				if (held) late.host.appendMessage(userTurn("the host goes on"));
				else {
					late.copy.appendMessage(commandOutput);
					await late.copy.close().catch(() => undefined);
				}
				await until(() => crossed >= crossable, 10_000, { what: "the crossed reads" });
				reads.mockRestore();
				// The next write that lands once the crossed send has ended sends the copy again.
				await until(
					async () => {
						late.host.appendMessage(userTurn("the host goes on"));
						await late.host.flush();
						return !late.copy.holdsTranscript();
					},
					10_000,
					{ what: "the send after the crossed one" },
				);
				await late.storage.drain();
				const content = await late.content();
				const file = late.copy.getSessionFile() ?? "";
				expect({
					plain,
					sameFile: file === late.file,
					secret: times(content, MADE_UP_SECRET),
					output: times(content, "the command's output"),
				}).toEqual({ plain: true, sameFile: true, secret: 0, output: 1 });
			}, 30_000);
		}

		// On files no write of the host leaves a send held.
		it.skipIf(name === "file")(
			"sends the held copy once more, and not once for each, where several closes joined a send that left it held",
			async () => {
				await using late = await handOver();
				await late.comeBack();
				const others: SessionManager[] = [];
				for (let other = 0; other < 3; other++) {
					const manager = SessionManager.create(late.dir.path(), late.dir.join("sessions"), late.storage, {
						suppressBreadcrumb: true,
					});
					await manager.ensureOnDisk();
					others.push(manager);
				}
				await late.lateSaveRefused();
				const readChunks = late.storage.readChunks?.bind(late.storage) as (
					...args: unknown[]
				) => AsyncIterable<Uint8Array>;
				let reads = 0;
				let closing: Promise<void[]> | undefined;
				const spy = vi.spyOn(late.storage, "readChunks").mockImplementation(async function* (...args: unknown[]) {
					yield* readChunks(...args);
					if (args[0] !== late.file) return;
					reads++;
					// The host crosses each read of two sends, which read three times each.
					if (reads <= 6) {
						late.host.appendMessage(userTurn(`crossed ${reads}.`));
						await late.host.flush();
					}
					if (reads !== 3) return;
					closing = Promise.all(others.map(manager => manager.close()));
					// The closes that joined this send wait for it, so the read goes on after a while.
					await Promise.race([closing, Bun.sleep(500)]);
				} as typeof late.storage.readChunks & {});
				late.host.appendMessage(userTurn("the host goes on"));
				await until(() => closing !== undefined, 10_000, { what: "the closes" });
				await closing;
				const joined = { reads, held: late.copy.holdsTranscript() };
				late.host.appendMessage(userTurn("the next write that lands"));
				await until(() => !late.copy.holdsTranscript(), 10_000, { what: "the send after the next write" });
				spy.mockRestore();
				await late.storage.drain();
				const content = await late.content();
				expect({ joined, reads, output: times(content, "the command's output") }).toEqual({
					joined: { reads: 6, held: true },
					reads: 7,
					output: 1,
				});
			},
			30_000,
		);

		for (const away of [false, true]) {
			it(`replaces nothing stored where a header change${away ? " made while the store was away" : ""} would send the copy's whole transcript, says so, and still appends`, async () => {
				await using late = await handOver();
				const warned = vi.spyOn(logger, "warn");
				if (away) {
					const accept = late.refuse();
					await late.copy.setTaskPromptCacheKey("another key").catch(() => undefined);
					accept();
				}
				await late.comeBack();
				await late.edit(late.edited, `first: NEW ${"x".repeat(MADE_UP_SECRET.length)}`);
				if (!away) await late.copy.setTaskPromptCacheKey("another key");
				await late.lateSave();
				const said = warned.mock.calls.filter(([message]) =>
					message.startsWith("Left a session copy's own change out"),
				);
				warned.mockRestore();
				const content = await late.content();
				expect({
					said: said.length > 0,
					edit: times(content, "first: NEW"),
					old: times(content, "first: OLD"),
					output: times(content, "the command's output"),
					file: late.copy.getSessionFile() === late.file,
					// A header change that a SQL store refused is not tried again where the next append fits.
				}).toEqual({ said: !away || name === "file", edit: 1, old: 0, output: 1, file: true });
			}, 30_000);
		}

		// The file store never takes a claim back.
		it.skipIf(name === "file")(
			"replaces nothing stored where the copy sends its whole transcript after all, as its claim is lost for a moment, and still appends",
			async () => {
				await using late = await handOver();
				await late.comeBack();
				await late.edit(late.edited, `first: NEW ${"x".repeat(MADE_UP_SECRET.length)}`);
				await late.host.newSession();
				// The write asks twice whether the session is another's: it is at first, and free the second time.
				const lost = vi.spyOn(late.storage, "sessionClaimLost").mockReturnValueOnce(true);
				const warned = vi.spyOn(logger, "warn");
				await late.copy.setTaskPromptCacheKey("another key");
				const kept = warned.mock.calls.filter(([message]) =>
					message.startsWith("Kept a session copy's whole transcript"),
				);
				warned.mockRestore();
				lost.mockRestore();
				await late.lateSave();
				const content = await late.content();
				expect({
					kept: kept.length,
					edit: times(content, "first: NEW"),
					old: times(content, "first: OLD"),
					output: times(content, "the command's output"),
					file: late.copy.getSessionFile() === late.file,
				}).toEqual({ kept: 1, edit: 1, old: 0, output: 1, file: true });
			},
			30_000,
		);

		it("leaves an edit the host owed when the copy was made to the host, which stores it as it leaves", async () => {
			await using late = await handOver({ before: host => oweEdit(host, "second: owed by the host") });
			await late.host.newSession();
			const wholeWrites = countWholeWrites(late.storage);
			await late.lateSave();
			const whole = wholeWrites();
			const content = await late.content();
			expect({
				whole,
				edit: times(content, "second: owed by the host"),
				old: times(content, "second: untouched"),
				output: times(content, "the command's output"),
			}).toEqual({ whole: 0, edit: 1, old: 0, output: 1 });
		}, 30_000);

		for (const dropped of [false, true]) {
			it(`writes nothing whole where the host could not store the edit it owed, which ${dropped ? "a second /new drops" : "keeps it in the session"}`, async () => {
				await using late = await handOver({ before: host => oweEdit(host, "second: owed by the host") });
				const before = await late.content();
				const accept = refuseWholeWrites(late.storage, late.file);
				const left = await late.host.newSession().then(
					() => true,
					() => false,
				);
				if (dropped) await late.host.newSession();
				accept();
				const stayed = late.host.getSessionFile() === late.file;
				const wholeWrites = countWholeWrites(late.storage);
				// A transition that did not happen closes the copy unused: the output goes to the session the user is still in.
				if (dropped) await late.lateSave();
				else await late.copy.close();
				const whole = wholeWrites();
				const content = await late.content();
				expect({
					left,
					stayed,
					whole,
					kept: content.startsWith(before),
					edit: times(content, "second: owed by the host"),
					output: times(content, "the command's output"),
				}).toEqual({ left: false, stayed: !dropped, whole: 0, kept: true, edit: 0, output: dropped ? 1 : 0 });
			}, 30_000);
		}

		for (const end of ["close", "flush"] as const) {
			it(`keeps the host's later edit of the same length and the edit it owed when the copy was made, on a ${end}`, async () => {
				await using late = await handOver({ before: host => oweEdit(host, "second: owed by the host") });
				await late.comeBack();
				await late.edit(late.edited, `first: NEW ${"x".repeat(MADE_UP_SECRET.length)}`);
				late.copy.appendMessage(commandOutput);
				if (end === "flush") await late.copy.flush();
				await late.copy.close();
				const content = await late.content();
				expect({
					first: times(content, "first: NEW"),
					old: times(content, "first: OLD"),
					owed: times(content, "second: owed by the host"),
					output: times(content, "the command's output"),
				}).toEqual({ first: 1, old: 0, owed: 1, output: 1 });
			}, 30_000);
		}

		it("keeps the host's edit when the command ends while the host's rewrite is under way", async () => {
			await using late = await handOver();
			await late.comeBack();
			const rewritten = late.edit(late.edited, "first: NEW and longer than it was");
			await late.lateSave();
			await rewritten;
			await late.host.close();
			const content = await late.content();
			expect({
				first: times(content, "first: NEW"),
				old: times(content, "first: OLD"),
				output: times(content, "the command's output"),
			}).toEqual({ first: 1, old: 0, output: 1 });
		}, 30_000);

		it("keeps the title the host gave the session meanwhile", async () => {
			await using late = await handOver({ before: host => oweEdit(host, "second: owed by the host") });
			await late.comeBack();
			await late.host.setSessionName("the new title", "user");
			late.host.appendMessage(userTurn("the host goes on"));
			await late.host.flush();
			await late.lateSave();
			const reopened = await SessionManager.open(late.file, late.dir.join("sessions"), late.storage, {
				suppressBreadcrumb: true,
			});
			expect(reopened.getSessionName()).toBe("the new title");
			await reopened.close();
		}, 30_000);

		for (const place of ["before", "after"] as const) {
			it(`loses and unmasks no entry of a compacted session, where the host changed one ${place} the cut`, async () => {
				using dir = TempDir.createSync("@omp-late-copy-");
				await using store = await open(dir);
				const generated = await generateSession(dir.join("generated"), 1.25 * 1024 * 1024, {
					lastBefore: 300 * 1024,
				});
				const text = await Bun.file(generated.file).text();
				const file = dir.join("sessions", path.basename(generated.file));
				await store.storage.writeText(file, text);
				const opened = () =>
					SessionManager.open(file, dir.join("sessions"), store.storage, { suppressBreadcrumb: true });
				const host = await opened();
				host.setStoreMasking({ enabled: () => true, agentDir: dir.path() });
				const running = host.getCwd();
				host.appendMessage(userTurn("the host before the command ends"));
				await host.flush();
				const copy = host.cloneCurrentSession();
				await host.newSession();
				await host.setSessionFile(file);
				const turns = host.getEntries().filter(entry => entry.type === "message" && entry.message.role === "user");
				host.updateEntryBody((place === "before" ? turns[0] : turns.at(-1))?.id ?? "", entry => {
					if (entry.type === "message" && entry.message.role === "user")
						entry.message.content = `changed by the host, ${MADE_UP_SECRET}`;
				});
				const project = dir.join("other-project");
				await Bun.write(path.join(project, ".omp", "secrets.yml"), `- type: plain\n  content: ${MADE_UP_SECRET}\n`);
				host.setCwdWithoutRelocation(project);
				await host.rewriteEntries();
				host.appendMessage(userTurn("the host goes on"));
				await host.flush();
				copy.appendMessage(commandOutput);
				await copy.close();
				const content = await store.content(file);
				const ids = (body: string) =>
					Array.from(body.matchAll(/^\{"type":"[^"]+","id":"([^"]+)"/gm), match => match[1]);
				await host.close();
				expect({
					elsewhere: running !== project,
					lost: ids(text).filter(id => !ids(content).includes(id)).length,
					twice: ids(content).length - new Set(ids(content)).size,
					secret: times(content, MADE_UP_SECRET),
					changed: times(content, "changed by the host, [REDACTED"),
					goesOn: times(content, "the host goes on"),
					output: times(content, "the command's output"),
				}).toEqual({
					elsewhere: true,
					lost: 0,
					twice: 0,
					secret: 0,
					changed: 1,
					goesOn: 1,
					output: 1,
				});
			}, 60_000);
		}

		it("stores the output of a command whose session the user never comes back to", async () => {
			await using late = await handOver();
			await late.host.newSession();
			await late.lateSave();
			const content = await late.content();
			expect({ first: times(content, "first: OLD"), output: times(content, "the command's output") }).toEqual({
				first: 1,
				output: 1,
			});
		}, 30_000);
	});
}

/** Edit the second turn of `host` with a whole write that its store refuses: the edit stays owed. */
async function oweEdit(host: SessionManager, text: string): Promise<void> {
	const turn = host.getEntries().find(entry => entry.type === "message" && JSON.stringify(entry).includes("second: "));
	host.updateEntryBody(turn?.id ?? "", entry => {
		if (entry.type === "message" && entry.message.role === "user") entry.message.content = text;
	});
	const accept = refuseWholeWrites(host.getStorage(), host.getSessionFile() ?? "");
	await expect(host.rewriteEntries()).rejects.toThrow("no space");
	accept();
}

/** Has `storage` refuse every whole write of `file` until the function returned is called. */
function refuseWholeWrites(storage: SessionStorage, file: string): () => void {
	const refuse = (target: string) => {
		if (target === file) throw Object.assign(new Error("no space"), { code: "ENOSPC" });
	};
	const { writeLinesAtomic, writeLinesSync } = storage;
	const spies = [
		vi.spyOn(storage, "writeLinesAtomic").mockImplementation(async (target, lines, options) => {
			refuse(target);
			await writeLinesAtomic?.call(storage, target, lines, options);
		}),
		vi.spyOn(storage, "writeLinesSync").mockImplementation((target, lines, options) => {
			refuse(target);
			writeLinesSync?.call(storage, target, lines, options);
		}),
	];
	return () => {
		for (const spy of spies) spy.mockRestore();
	};
}
