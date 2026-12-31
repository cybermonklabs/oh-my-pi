/**
 * A write to a session file must meet the file this session loaded or wrote, not only one of its length: another
 * session's file of the same length, renamed over the path, keeps its bytes, and the live session goes on in a sibling.
 * This session's own writes that put another file at its path are no such replacement, nor is a file system that
 * numbers a file anew at each look.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { FileLock } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as sessionLoader from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { assistant } from "../helpers/refusing-session-stores";
import { useAgentDir } from "../helpers/settings-test-state";
import { UnleasedSessionStorage } from "../helpers/unleased-session-storage";

const SESSION_STORAGE_MODULE = path.join(import.meta.dir, "../../src/session/session-storage.ts");
const TURNS = /turn \d+ of \w+/g;

let dir: TempDir;
let cleanup: AsyncDisposableStack;

beforeEach(() => {
	cleanup = new AsyncDisposableStack();
	dir = TempDir.createSync("@omp-replaced-file-");
	cleanup.defer(() => dir.removeSync());
	useAgentDir(cleanup, dir.join("agent"));
});

afterEach(async () => {
	vi.restoreAllMocks();
	await cleanup.disposeAsync();
});

/** Counts the whole bodies it writes, and the ones it refuses: a session that takes its own file for another's has both. */
class CountingStorage extends FileSessionStorage {
	wholeWrites = 0;
	refused = 0;
	override renameSync(from: string, to: string): void {
		this.wholeWrites++;
		super.renameSync(from, to);
	}
	override writeLinesSync(...args: Parameters<FileSessionStorage["writeLinesSync"]>): void {
		try {
			super.writeLinesSync(...args);
		} catch (error) {
			this.refused++;
			throw error;
		}
	}
	override async writeLinesAtomic(...args: Parameters<FileSessionStorage["writeLinesAtomic"]>): Promise<void> {
		try {
			await super.writeLinesAtomic(...args);
		} catch (error) {
			this.refused++;
			throw error;
		}
	}
}

const say = (manager: SessionManager, turn: number) =>
	manager.appendMessage({ role: "user", content: `turn ${turn} of ours`, timestamp: turn });

const turnsIn = (file: string): string[] => fs.readFileSync(file, "utf8").match(TURNS) ?? [];

function fileOf(manager: SessionManager): string {
	const file = manager.getSessionFile();
	if (!file) throw new Error("the session has no file");
	return file;
}

/** A session with one stored turn. */
async function started<T extends FileSessionStorage>(storage: T): Promise<{ manager: SessionManager; file: string }> {
	const sessions = fs.realpathSync(dir.path());
	const manager = SessionManager.create(sessions, path.join(sessions, "sessions"), storage, {
		suppressBreadcrumb: true,
	});
	cleanup.defer(() => manager.close().catch(() => {}));
	say(manager, 1);
	manager.appendMessage(assistant("the reply"));
	await manager.flush();
	return { manager, file: fileOf(manager) };
}

/** Renames another session's file of the same length over `file`, and returns what that one holds. */
function replaceByAnotherSession(manager: SessionManager, file = fileOf(manager)): string {
	const own = fs.readFileSync(file, "utf8");
	const other = own.replaceAll(manager.getSessionId(), Bun.randomUUIDv7()).replaceAll("of ours", "of them");
	expect(Buffer.byteLength(other)).toBe(Buffer.byteLength(own));
	fs.writeFileSync(`${file}.new`, other);
	fs.renameSync(`${file}.new`, file);
	return other;
}

/** The session went on in a sibling of `file` with `turns`, and `file` holds `other` alone. */
function expectSibling(manager: SessionManager, file: string, other: string, turns: number[]): void {
	const sibling = fileOf(manager);
	expect({ moved: sibling !== file, replaced: fs.readFileSync(file, "utf8") }).toEqual({
		moved: true,
		replaced: other,
	});
	expect(turnsIn(sibling)).toEqual(turns.map(turn => `turn ${turn} of ours`));
}

describe("another session's file of the same length at the session's path", () => {
	it("gets no append, with the writer open or closed", async () => {
		for (const open of [true, false]) {
			const { manager, file } = await started(new FileSessionStorage());
			if (open) say(manager, 2);
			const other = replaceByAnotherSession(manager);
			say(manager, 3);
			await manager.flush();
			expectSibling(manager, file, other, open ? [1, 2, 3] : [1, 3]);
		}
	});

	it("gets no append when it comes between the look at the file and the append", async () => {
		const storage = new FileSessionStorage();
		const { manager, file } = await started(storage);
		let other = "";
		const openWriter = storage.openWriter.bind(storage);
		vi.spyOn(storage, "openWriter").mockImplementationOnce((...args) => {
			const writer = openWriter(...args);
			other = replaceByAnotherSession(manager);
			return writer;
		});
		say(manager, 2);
		await manager.flush();
		expectSibling(manager, file, other, [1, 2]);
	});

	it("is not replaced by a whole write", async () => {
		const { manager, file } = await started(new FileSessionStorage());
		const other = replaceByAnotherSession(manager);
		await manager.rewriteEntries();
		expectSibling(manager, file, other, [1]);
	});

	it("is not taken for the file a whole write has just put there", async () => {
		class Storage extends FileSessionStorage {
			afterWrite: (() => void) | undefined;
			override async writeLinesAtomic(...args: Parameters<FileSessionStorage["writeLinesAtomic"]>) {
				await super.writeLinesAtomic(...args);
				this.afterWrite?.();
			}
		}
		const storage = new Storage();
		const { manager, file } = await started(storage);
		let other = "";
		storage.afterWrite = () => {
			storage.afterWrite = undefined;
			other = replaceByAnotherSession(manager);
		};
		await manager.rewriteEntries();
		say(manager, 2);
		await manager.flush();
		expectSibling(manager, file, other, [1, 2]);
	});

	for (const when of ["before", "during"]) {
		it(`gets no turn that a held lock refused ${when} a reload`, async () => {
			const { manager, file } = await started(new FileSessionStorage());
			let other = "";
			const refuseAndReplace = () => {
				const lock = FileLock.tryAcquire(path.join(path.dirname(file), `.${path.basename(file)}.lock.os`));
				expect(lock.acquired).toBe(true);
				try {
					say(manager, 2);
					expect(turnsIn(file)).toEqual(["turn 1 of ours"]);
					other = replaceByAnotherSession(manager);
				} finally {
					lock.release();
				}
			};
			const visit = sessionLoader.visitSessionFile;
			const read = vi.spyOn(sessionLoader, "visitSessionFile");
			if (when === "before") refuseAndReplace();
			else {
				read.mockImplementationOnce(async (...args) => {
					const visited = await visit(...args);
					refuseAndReplace();
					return visited;
				});
			}
			await manager.setSessionFile(file).catch(() => {});
			say(manager, 3);
			await manager.flush();
			expectSibling(manager, file, other, [1, 2, 3]);
		});
	}

	it("gets no turn when it comes during the last read of a reload, or after the reload", async () => {
		for (const when of ["during", "after"]) {
			const { manager, file } = await started(new FileSessionStorage());
			let other = "";
			const visit = sessionLoader.visitSessionFile;
			const read = vi.spyOn(sessionLoader, "visitSessionFile");
			if (when === "during") {
				read.mockImplementationOnce(async (...args) => {
					const visited = await visit(...args);
					other = replaceByAnotherSession(manager);
					return visited;
				});
			}
			// As an agent session does for a reload: the claim stays held, so the next write takes none, which reads the header.
			const claim = manager.takeSessionClaim();
			await manager.setSessionFile(file);
			manager.commitSessionClaim(claim);
			if (when === "after") other = replaceByAnotherSession(manager);
			say(manager, 2);
			await manager.flush();
			expectSibling(manager, file, other, [1, 2]);
			read.mockRestore();
		}
	});
});

describe("a file the session itself put at its path", () => {
	const REPLACES: Record<string, (manager: SessionManager, storage: CountingStorage) => Promise<unknown>> = {
		"a whole write": manager => manager.rewriteEntries(),
		"a whole write where the rename over a file fails with EPERM": (manager, storage) => {
			vi.spyOn(storage, "renameSync").mockImplementationOnce(() => {
				throw Object.assign(new Error("EPERM"), { code: "EPERM" });
			});
			return manager.rewriteEntries();
		},
		"a move": manager => manager.moveTo(dir.path(), dir.join("moved")),
		"a move to another device": (manager, storage) => {
			vi.spyOn(storage, "rename").mockImplementation(async () => {
				throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
			});
			return manager.moveTo(dir.path(), dir.join("moved"));
		},
		"a move and its rollback": async manager => {
			const before = manager.captureState();
			await manager.moveTo(dir.path(), dir.join("moved"));
			await manager.rollbackMove(before);
		},
		"a move that fails after the rename": async manager => {
			fs.mkdirSync(fileOf(manager).replace(/\.jsonl$/, ""));
			const rename = fs.promises.rename;
			vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
				if (!String(from).endsWith(".jsonl")) throw new Error("the artifacts stay");
				await rename(from, to);
			});
			await expect(manager.moveTo(dir.path(), dir.join("moved"))).rejects.toThrow("the artifacts stay");
		},
		"a project move that copies the files": async manager => {
			const from = path.dirname(fileOf(manager));
			const to = path.join(path.dirname(from), "moved");
			await manager.freezeProjectJournal();
			fs.cpSync(from, to, { recursive: true });
			fs.rmSync(from, { recursive: true });
			manager.adoptProjectJournal([{ from, to }]);
			manager.thawProjectJournal();
			// The first write after it is a whole one, for the header's new directories.
			await manager.rewriteEntries();
		},
		"a new title": manager => manager.setSessionName("another title", "user"),
		"a reload": manager => manager.setSessionFile(fileOf(manager)),
		"a switch to another stored session": async manager => {
			const other = await started(new FileSessionStorage());
			await other.manager.close();
			await manager.setSessionFile(other.file);
		},
		"the restore of an earlier state": async manager => {
			const before = manager.captureState();
			await manager.newSession();
			manager.restoreState(before);
		},
	};
	for (const [name, replace] of Object.entries(REPLACES)) {
		it(`is its own after ${name}, and another's file there is not`, async () => {
			const storage = new CountingStorage();
			const { manager } = await started(storage);
			await replace(manager, storage);
			const file = fileOf(manager);
			const id = manager.getSessionId();
			storage.wholeWrites = 0;
			say(manager, 2);
			await manager.flush();
			const { wholeWrites, refused } = storage;
			expect({ file: fileOf(manager), id: manager.getSessionId(), wholeWrites, refused }).toEqual({
				file,
				id,
				wholeWrites: 0,
				refused: 0,
			});
			expect(turnsIn(file)).toEqual(["turn 1 of ours", "turn 2 of ours"]);

			const other = replaceByAnotherSession(manager);
			say(manager, 3);
			await manager.flush();
			expectSibling(manager, file, other, [1, 2, 3]);
		});
	}
});

it("keeps every turn of two processes that rewrite the same session in turn, at the same length", async () => {
	const { manager, file } = await started(new UnleasedSessionStorage());
	manager.appendMessage({ role: "user", content: "x".repeat(2_000), timestamp: 1 });
	await manager.flush();
	const script = dir.join("other-process.ts");
	// It blanks as much of the long entry as its own turn takes, so the size of the file tells nothing.
	fs.writeFileSync(
		script,
		`import * as fs from "node:fs";
		import { FileSessionStorage } from ${JSON.stringify(SESSION_STORAGE_MODULE)};
		const [file, turn] = process.argv.slice(2);
		const text = fs.readFileSync(file, "utf8");
		const parentId = JSON.parse(text.trimEnd().split("\\n").at(-1)).id;
		const line = JSON.stringify({
			type: "message", id: "other-" + turn, parentId, timestamp: new Date().toISOString(),
			message: { role: "user", content: "turn " + turn + " of theirs", timestamp: 1 },
		}) + "\\n";
		await new FileSessionStorage().writeTextAtomic(file, text.replace("x".repeat(line.length), "") + line, {
			expectedSize: Buffer.byteLength(text),
		});`,
	);
	const expected = ["turn 1 of ours"];
	for (let turn = 2; turn < 6; turn++) {
		const size = fs.statSync(file).size;
		const other = Bun.spawnSync([process.execPath, script, file, String(turn)], { env: process.env });
		expect({ exit: other.exitCode, errors: other.stderr.toString() }).toEqual({ exit: 0, errors: "" });
		expect(fs.statSync(file).size).toBe(size);
		if (turn % 2) say(manager, turn);
		await manager.rewriteEntries();
		expected.push(`turn ${turn} of theirs`, ...(turn % 2 ? [`turn ${turn} of ours`] : []));
	}
	expect(fileOf(manager)).toBe(file);
	expect(turnsIn(file).sort()).toEqual(expected.sort());
}, 60_000);

describe("a file system that does not number its files", () => {
	const NUMBERS: Record<string, () => number> = {
		"another number at each look": (
			(look = 1) =>
			() =>
				look++
		)(),
		"0 for every file": () => 0,
	};
	for (const [name, number] of Object.entries(NUMBERS)) {
		it(`leaves the size to decide alone (${name})`, async () => {
			const statSync = fs.statSync;
			const isTranscript = (file: unknown): boolean => String(file).endsWith(".jsonl");
			vi.spyOn(fs, "statSync").mockImplementation(((file: fs.PathLike, options?: fs.StatSyncOptions) => {
				const stats = statSync(file, options);
				if (stats && isTranscript(file)) stats.ino = options?.bigint ? BigInt(number()) : number();
				return stats;
			}) as typeof fs.statSync);
			const storage = new CountingStorage();
			const { manager, file } = await started(storage);
			storage.wholeWrites = 0;
			say(manager, 2);
			await manager.rewriteEntries();
			say(manager, 3);
			await manager.setSessionFile(file);
			say(manager, 4);
			await manager.flush();
			const { wholeWrites, refused } = storage;
			expect({ file: fileOf(manager), wholeWrites, refused }).toEqual({ file, wholeWrites: 1, refused: 0 });
			expect(turnsIn(file)).toEqual([1, 2, 3, 4].map(turn => `turn ${turn} of ours`));

			const longer = `${fs.readFileSync(file, "utf8").replaceAll(manager.getSessionId(), Bun.randomUUIDv7())}\n`;
			fs.writeFileSync(`${file}.new`, longer);
			fs.renameSync(`${file}.new`, file);
			say(manager, 5);
			await manager.flush();
			expect({ moved: fileOf(manager) !== file, replaced: fs.readFileSync(file, "utf8") }).toEqual({
				moved: true,
				replaced: longer,
			});
		});
	}
});
