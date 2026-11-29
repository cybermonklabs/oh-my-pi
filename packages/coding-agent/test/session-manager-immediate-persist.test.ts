import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	MemorySessionStorage,
	type SessionStorageWriter,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { parseJsonlLenient, TempDir } from "@oh-my-pi/pi-utils";

const tempDirs: TempDir[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
});

const model = getBundledModel("anthropic", "claude-sonnet-4-5");
if (!model) throw new Error("Expected built-in anthropic model to exist");
const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

const user = (content: string) => ({ role: "user" as const, content, timestamp: Date.now() });

function assistant(text: string) {
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: zeroCost },
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

const TURN_KINDS = ["user", "assistant", "custom:tool_execution_start", "toolResult"];

/** Appends one user → assistant → tool start → tool result turn (kinds: TURN_KINDS). */
function appendTurn(manager: SessionManager, tag: string): void {
	manager.appendMessage(user(`${tag}-user`));
	manager.appendMessage(assistant(`${tag}-assistant`));
	manager.appendCustomEntry("tool_execution_start", { toolCallId: `${tag}-call`, toolName: "bash" });
	manager.appendMessage({
		role: "toolResult",
		toolCallId: `${tag}-call`,
		toolName: "bash",
		content: [{ type: "text", text: "hi" }],
		isError: false,
		timestamp: Date.now(),
	});
}

type RawEntry = { type: string; customType?: string; message?: { role: string; content: unknown } };

function parseEntries(text: string): RawEntry[] {
	return parseJsonlLenient<RawEntry>(text).filter(entry => entry.type !== "title");
}

const readEntries = (file: string) => parseEntries(fs.readFileSync(file, "utf8"));

function entryKind(entry: RawEntry): string {
	if (entry.type === "message") return entry.message?.role ?? "message";
	return entry.type === "custom" ? `custom:${entry.customType}` : entry.type;
}

const readKinds = (file: string) => readEntries(file).map(entryKind);

function createFileSession(storage?: FileSessionStorage) {
	const dir = TempDir.createSync("@pi-immediate-persist-");
	tempDirs.push(dir);
	const cwd = dir.path();
	const sessionDir = path.join(cwd, "sessions");
	const manager = SessionManager.create(cwd, sessionDir, storage);
	const sessionFile = manager.getSessionFile();
	if (!sessionFile) throw new Error("Expected a persisted session file path");
	return { cwd, sessionDir, manager, sessionFile };
}

/** The ids of `manager`'s entries in file order, and of its branch. */
function orderAndBranch(manager: SessionManager): { order: string[]; branch: string[] } {
	return {
		order: manager.getEntries().map(entry => entry.id),
		branch: manager.getBranch().map(entry => entry.id),
	};
}

/** The line of an entry another writer appends, under `parentId`. */
function foreignLine(id: string, parentId: string | null, padding?: string): string {
	const data = padding === undefined ? {} : { padding };
	const entry = { type: "custom", customType: "note", id, parentId, timestamp: new Date().toISOString(), data };
	return `${JSON.stringify(entry)}\n`;
}

/** {@link foreignLine} padded to exactly `bytes` bytes, newline included. */
function foreignLineOfSize(id: string, parentId: string | null, bytes: number): string {
	const padding = bytes - Buffer.byteLength(foreignLine(id, parentId, ""));
	if (padding < 0) throw new Error(`A line of ${bytes} bytes cannot hold entry ${id}`);
	return foreignLine(id, parentId, "x".repeat(padding));
}

/** What another writer builds a replacement from: the file before the session's newest line, and lines of it. */
interface ReplacedFile {
	before: string;
	firstLine: string;
	promptLine: string;
	seedId: string;
	firstId: string;
}

/**
 * A session whose writer wrote the file's last line, so the bytes another writer appends after it can be read as
 * that writer's entries at the session's next append.
 */
function sessionWithWrittenLine(storage?: FileSessionStorage) {
	const { manager, sessionFile } = createFileSession(storage);
	// The first assistant message writes the whole file; the entry after it is an append.
	const seedId = manager.appendMessage(assistant("seed"));
	const firstId = manager.appendMessage(user("first"));
	return { manager, sessionFile, seedId, firstId };
}

/** Runs `afterRead` once the session opens a reader on its file: another writer between that read and its append. */
class AfterReadStorage extends FileSessionStorage {
	afterRead: ((sessionFile: string) => void) | undefined;

	override openWriter(
		fpath: string,
		options?: { flags?: "a" | "w"; onError?: (err: Error) => void },
	): SessionStorageWriter {
		const writer = super.openWriter(fpath, options);
		const openReader = writer.openReaderSync?.bind(writer);
		if (openReader) {
			writer.openReaderSync = () => {
				const reader = openReader();
				const afterRead = this.afterRead;
				this.afterRead = undefined;
				afterRead?.(fpath);
				return reader;
			};
		}
		return writer;
	}
}

describe("SessionManager JSONL software-crash durability", () => {
	it("puts completed entries on disk before append returns, so a crash snapshot reopens them", async () => {
		const { cwd, manager, sessionFile } = createFileSession();

		manager.appendMessage(user("queued before assistant"));
		expect(fs.existsSync(sessionFile)).toBe(false);
		manager.appendMessage(assistant("hello"));
		expect(readKinds(sessionFile)).toEqual(["session", "user", "assistant"]);

		// No flush, await, or microtask: a SIGKILL right after append must not drop these.
		manager.appendMessage(user("written immediately"));
		expect(readEntries(sessionFile)[3]?.message?.content).toBe("written immediately");
		appendTurn(manager, "post");
		expect(readKinds(sessionFile)).toEqual(["session", "user", "assistant", "user", ...TURN_KINDS]);

		const crashPath = path.join(cwd, "crashed-session.jsonl");
		fs.writeFileSync(crashPath, fs.readFileSync(sessionFile));
		const reopened = await SessionManager.open(crashPath);
		expect(
			reopened.getEntries().map(entry => {
				if (entry.type === "message") return entry.message.role;
				return entry.type === "custom" ? `custom:${entry.customType}` : entry.type;
			}),
		).toEqual(["user", "assistant", "user", ...TURN_KINDS]);
	});

	it("rewrites a malformed resumed tail before appending another entry", async () => {
		const { manager, sessionFile } = createFileSession();
		manager.appendMessage(assistant("seed"));
		await manager.close();

		fs.appendFileSync(sessionFile, '{"type":"message","id":"torn","message":{"role":"user","content":"lost');
		const resumed = await SessionManager.open(sessionFile);
		resumed.appendMessage(user("after resume"));

		const entries = readEntries(sessionFile);
		expect(entries.map(entryKind)).toEqual(["session", "assistant", "user"]);
		expect(entries[2]?.message?.content).toBe("after resume");
		await resumed.close();
	});

	// If this regresses, a session resumed while its previous process was still closing resumes the next time on
	// that process's exit marker instead of the branch the resumed session went on with, losing its newest entries:
	// a full rewrite after the marker landed moves it past the resumed session's entries, and a load takes the last
	// entry of the file as the leaf.
	it("resumes the resumed session's branch after its previous process appended an exit marker", async () => {
		const { manager: previous, sessionFile } = createFileSession();
		const seedId = previous.appendMessage(assistant("seed"));
		await previous.flush();

		const resumed = await SessionManager.open(sessionFile);
		const exitId = previous.appendCustomEntry("session_exit", { reason: "dispose", kind: "normal" });
		await previous.close();
		const promptId = resumed.appendMessage(user("after resume"));
		// Any later full rewrite (a prune, an elide, a migration) writes the entries in the order the session holds them.
		await resumed.rewriteEntries();
		await resumed.close();

		const reopened = await SessionManager.open(sessionFile);
		expect({
			order: reopened.getEntries().map(entry => entry.id),
			branch: reopened.getBranch().map(entry => entry.id),
			exitParent: reopened.getEntry(exitId)?.parentId,
		}).toEqual({ order: [seedId, exitId, promptId], branch: [seedId, promptId], exitParent: seedId });
		await reopened.close();
	});

	// If this regresses, a title change (an auto title, `/rename`) appended after another writer's entry lands past it
	// while the session counts only its own bytes, and the next full rewrite moves that entry past the title change:
	// the next resume lands on it and leaves the session's newest entries off the branch.
	it("resumes the session's branch after a title change that followed its previous process's exit marker", async () => {
		const { manager: previous, sessionFile } = createFileSession();
		const seedId = previous.appendMessage(assistant("seed"));
		const firstId = previous.appendMessage(user("first"));
		await previous.flush();

		const resumed = await SessionManager.open(sessionFile);
		const promptId = resumed.appendMessage(user("after resume"));
		const answerId = resumed.appendMessage(assistant("answer"));
		// The previous process, still closing, appends its exit marker after the resumed session's entries.
		const exitId = previous.appendCustomEntry("session_exit", { reason: "dispose", kind: "normal" });
		await previous.close();
		await resumed.setSessionName("Renamed after the exit marker", "user");
		const titleId = resumed.getLeafId();
		if (!titleId) throw new Error("Expected the title change as the leaf");
		// A full rewrite before any other append (a prune, an elide, a migration).
		await resumed.rewriteEntries();
		await resumed.close();

		const reopened = await SessionManager.open(sessionFile);
		expect(orderAndBranch(reopened)).toEqual({
			order: [seedId, firstId, promptId, answerId, exitId, titleId],
			branch: [seedId, firstId, promptId, answerId, titleId],
		});
		await reopened.close();
	});

	// If this regresses, a title change that meets the session file rewritten in place to the same size by another
	// writer, without the session's newest entry, either lands in that file (losing the session's entry) or is
	// followed by a full rewrite that overwrites it (losing the other writer's).
	it("keeps its own entries and the other writer's when a title change follows a same-size rewrite in place", async () => {
		const { manager, sessionFile, seedId, firstId } = sessionWithWrittenLine();
		const before = fs.readFileSync(sessionFile, "utf8");
		const promptId = manager.appendMessage(user("before the rewrite"));
		const promptLine = fs.readFileSync(sessionFile, "utf8").slice(before.length);
		fs.writeFileSync(sessionFile, `${before}${foreignLineOfSize("exit", firstId, Buffer.byteLength(promptLine))}`);
		await manager.setSessionName("Renamed after the rewrite", "user");
		const titleId = manager.getLeafId();
		if (!titleId) throw new Error("Expected the title change as the leaf");
		await manager.close();

		const reopened = await SessionManager.open(sessionFile);
		expect(orderAndBranch(reopened)).toEqual({
			order: [seedId, firstId, "exit", promptId, titleId],
			branch: [seedId, firstId, promptId, titleId],
		});
		await reopened.close();
	});

	// If this regresses, the session's next line is glued onto another writer's unfinished line, and a reload drops
	// the joined line: the session loses that entry and resumes on the one before it.
	it("keeps the session's next entry after another writer's unfinished line", async () => {
		const { manager, sessionFile, seedId, firstId } = sessionWithWrittenLine();
		fs.appendFileSync(sessionFile, '{"type":"custom","id":"torn"');
		const nextId = manager.appendMessage(user("after the torn line"));
		await manager.close();

		const reopened = await SessionManager.open(sessionFile);
		expect(orderAndBranch(reopened)).toEqual({ order: [seedId, firstId, nextId], branch: [seedId, firstId, nextId] });
		await reopened.close();
	});

	// If this regresses, an entry another writer appended under a parent this session does not hold ends the file
	// after the session's next full rewrite, and the next resume lands on it instead of the session's branch.
	it("keeps another writer's entry whose parent the session does not hold ahead of the session's next entry", async () => {
		const { manager, sessionFile, seedId, firstId } = sessionWithWrittenLine();
		fs.appendFileSync(sessionFile, foreignLine("orphan", "not-in-this-session"));
		const nextId = manager.appendMessage(user("after the orphan"));
		await manager.rewriteEntries();
		await manager.close();

		const reopened = await SessionManager.open(sessionFile);
		expect(orderAndBranch(reopened)).toEqual({
			order: [seedId, firstId, "orphan", nextId],
			branch: [seedId, firstId, nextId],
		});
		await reopened.close();
	});

	// If this regresses, the session's line lands after an entry another writer appended once the session had read
	// past its frontier, while the session counts only what it read: the next full rewrite moves that entry past the
	// session's line, and the next resume lands on it.
	it("keeps the file order when another writer appends between the session's read and its append", async () => {
		const storage = new AfterReadStorage();
		const { manager, sessionFile, seedId, firstId } = sessionWithWrittenLine(storage);
		fs.appendFileSync(sessionFile, foreignLine("before-read", firstId));
		storage.afterRead = file => fs.appendFileSync(file, foreignLine("after-read", "before-read"));
		const nextId = manager.appendMessage(user("after the race"));
		await manager.rewriteEntries();
		await manager.close();

		const reopened = await SessionManager.open(sessionFile);
		expect(orderAndBranch(reopened)).toEqual({
			order: [seedId, firstId, "before-read", "after-read", nextId],
			branch: [seedId, firstId, nextId],
		});
		await reopened.close();
	});

	// If this regresses, another writer that rewrites the file in place, to the same size, between the session's read
	// of the lines it appended and the session's append, gets the session's line appended to its file although that
	// file no longer holds the session's last line: the next resume finds the session's branch broken there.
	it("keeps its own entries when another writer rewrites the file in place between the session's read and its append", async () => {
		const storage = new AfterReadStorage();
		const { manager, sessionFile, seedId, firstId } = sessionWithWrittenLine(storage);
		const before = fs.readFileSync(sessionFile, "utf8");
		const firstLine = before.slice(before.lastIndexOf("\n", before.length - 2) + 1);
		const appended = foreignLine("before-read", firstId);
		fs.appendFileSync(sessionFile, appended);
		// The same bytes past the session's last line, which is replaced by another line of its size.
		const swapped = foreignLineOfSize("swap", seedId, Buffer.byteLength(firstLine));
		storage.afterRead = file =>
			fs.writeFileSync(file, `${before.slice(0, before.length - firstLine.length)}${swapped}${appended}`);
		const nextId = manager.appendMessage(user("after the rewrite"));
		await manager.close();

		const reopened = await SessionManager.open(sessionFile);
		expect(orderAndBranch(reopened)).toEqual({
			order: [seedId, "swap", "before-read", firstId, nextId],
			branch: [seedId, firstId, nextId],
		});
		await reopened.close();
	});

	// If this regresses, after another writer replaced the session file or rewrote it in place (an older omp's full
	// rewrite, a tool) without an entry the session wrote, the session's next line lands in that file: the next resume
	// finds the session's branch broken there. A file of the same size fails too: a file renamed over the path fails
	// whatever it holds, and one rewritten in place fails once it no longer ends with the session's last line.
	it.each([
		{
			replaced: "renamed a file of another size over it",
			inPlace: false,
			content: ({ before, firstId }: ReplacedFile) => `${before}${foreignLine("exit", firstId)}`,
			order: ["seed", "first", "exit", "prompt", "next"],
		},
		{
			replaced: "renamed a file of the same size over it, ending with the session's last line",
			inPlace: false,
			content: ({ before, firstLine, promptLine, seedId }: ReplacedFile) =>
				`${before.slice(0, before.length - firstLine.length)}${foreignLineOfSize("exit", seedId, Buffer.byteLength(firstLine))}${promptLine}`,
			order: ["seed", "first", "prompt", "exit", "next"],
		},
		{
			replaced: "rewrote it in place to the same size",
			inPlace: true,
			content: ({ before, promptLine, firstId }: ReplacedFile) =>
				`${before}${foreignLineOfSize("exit", firstId, Buffer.byteLength(promptLine))}`,
			order: ["seed", "first", "exit", "prompt", "next"],
		},
		{
			replaced: "rewrote it in place with whole entries past the session's last line",
			inPlace: true,
			content: ({ before, promptLine, firstId }: ReplacedFile) =>
				`${before}${foreignLineOfSize("exit", firstId, Buffer.byteLength(promptLine))}${foreignLine("after-exit", firstId)}`,
			order: ["seed", "first", "exit", "after-exit", "prompt", "next"],
		},
	])(
		"keeps its own entries and the other writer's after another writer $replaced",
		async ({ inPlace, content, order }) => {
			const { manager, sessionFile, seedId, firstId } = sessionWithWrittenLine();
			const before = fs.readFileSync(sessionFile, "utf8");
			const firstLine = before.slice(before.lastIndexOf("\n", before.length - 2) + 1);
			const promptId = manager.appendMessage(user("before the replacement"));
			const promptLine = fs.readFileSync(sessionFile, "utf8").slice(before.length);
			const replacement = content({ before, firstLine, promptLine, seedId, firstId });
			if (inPlace) {
				fs.writeFileSync(sessionFile, replacement);
			} else {
				fs.writeFileSync(`${sessionFile}.other`, replacement);
				fs.renameSync(`${sessionFile}.other`, sessionFile);
			}
			const nextId = manager.appendMessage(user("after the replacement"));
			await manager.close();

			const reopened = await SessionManager.open(sessionFile);
			const ids: Record<string, string> = { seed: seedId, first: firstId, prompt: promptId, next: nextId };
			expect(orderAndBranch(reopened)).toEqual({
				order: order.map(name => ids[name] ?? name),
				branch: [seedId, firstId, promptId, nextId],
			});
			await reopened.close();
		},
	);

	it("rejects a corrupt session header without overwriting recoverable transcript bytes", async () => {
		const { cwd } = createFileSession();
		const sessionFile = path.join(cwd, "corrupt-session.jsonl");
		const original = `{broken header\n${JSON.stringify({ type: "message", id: "m1", parentId: null, message: user("recover me") })}\n`;
		fs.writeFileSync(sessionFile, original);

		await expect(SessionManager.open(sessionFile, undefined, undefined, { initialCwd: cwd })).rejects.toThrow(
			"session header is missing or malformed",
		);
		expect(fs.readFileSync(sessionFile, "utf8")).toBe(original);
	});

	it("keeps pre-assistant sessions out of history through flush and shutdown", async () => {
		const { cwd, sessionDir, manager, sessionFile } = createFileSession();
		const expectAbsent = async () => {
			expect(fs.existsSync(sessionFile)).toBe(false);
			expect(await SessionManager.list(cwd, sessionDir)).toHaveLength(0);
		};

		manager.flushSync();
		await manager.close();
		await expectAbsent();

		manager.appendMessage(user("queued before assistant"));
		manager.flushSync();
		await expectAbsent();
	});

	it("lets explicit rewrites materialize pre-assistant entries", async () => {
		const { manager, sessionFile } = createFileSession();
		manager.appendMessage(user("persist me"));
		await manager.rewriteEntries();

		const entries = readEntries(sessionFile);
		expect(entries.map(entryKind)).toEqual(["session", "user"]);
		expect(entries[1]?.message?.content).toBe("persist me");
	});

	it("makes fenced appends durable while an atomic rewrite is paused", async () => {
		// Regression: the in-place atomic fence once marked entries dirty without writing, so a crash before the
		// paused publish resumed lost them; the abandoned atomic must also not clobber the superseding write.
		class PausedRewriteStorage extends MemorySessionStorage {
			readonly rewriteStarted = Promise.withResolvers<void>();
			readonly allowRewrite = Promise.withResolvers<void>();

			override async writeTextAtomic(filePath: string, content: string, options?: WriteTextAtomicOptions) {
				this.rewriteStarted.resolve();
				await this.allowRewrite.promise;
				if (options?.commitGuard && !options.commitGuard()) return;
				this.writeTextSync(filePath, content);
			}
		}

		const storage = new PausedRewriteStorage();
		const manager = SessionManager.create("/cwd", "/sessions", storage);
		manager.appendMessage(assistant("seed"));
		await manager.flush();
		manager.appendMessage(user("checkpoint"));
		await manager.flush();
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected session file");
		const storedKinds = async () => parseEntries(await storage.readText(sessionFile)).map(entryKind);

		const rewrite = manager.rewriteEntries();
		await storage.rewriteStarted.promise;
		appendTurn(manager, "fenced");

		const expected = ["session", "assistant", "user", ...TURN_KINDS];
		expect(await storedKinds()).toEqual(expected);
		storage.allowRewrite.resolve();
		await rewrite;
		await manager.flush();
		expect(await storedKinds()).toEqual(expected);
	});

	it("replaces a paused rewrite with a synchronous full write on file storage", async () => {
		// Stores that defer publishes (SQL, Redis) wait for the rewrite instead; sql-session-storage-manager.test.ts.
		const storage = new FileSessionStorage();
		const { manager, sessionFile } = createFileSession(storage);
		manager.appendMessage(assistant("seed"));
		await manager.flush();

		const rewriteStarted = Promise.withResolvers<void>();
		const allowRewrite = Promise.withResolvers<void>();
		const writeLinesAtomic = storage.writeLinesAtomic.bind(storage);
		storage.writeLinesAtomic = async (filePath, lines, options) => {
			rewriteStarted.resolve();
			await allowRewrite.promise;
			return writeLinesAtomic(filePath, lines, options);
		};
		const syncWrite = spyOn(storage, "writeLinesSync");

		const rewrite = manager.rewriteEntries();
		await rewriteStarted.promise;
		manager.appendMessage(user("fenced-user"));
		expect(syncWrite).toHaveBeenCalledTimes(1);
		expect(readKinds(sessionFile)).toEqual(["session", "assistant", "user"]);
		allowRewrite.resolve();
		await rewrite;
		await manager.flush();
		expect(readKinds(sessionFile)).toEqual(["session", "assistant", "user"]);
	});

	it("alerts once and retries all in-memory entries after a transient write failure", () => {
		const { manager, sessionFile } = createFileSession();
		manager.appendMessage(assistant("seed"));
		manager.appendMessage(user("ok-user"));

		const writeSpy = spyOn(fs, "writeSync").mockImplementation(() => {
			throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
		});
		const failures: Error[] = [];
		manager.onPersistenceError(error => failures.push(error));
		try {
			manager.appendMessage(user("failed-user"));
			expect(() => manager.flushSync()).toThrow("ENOSPC");
			writeSpy.mockRestore();
			manager.appendMessage(user("recovered-user"));
			manager.flushSync();
		} finally {
			writeSpy.mockRestore();
		}

		const users = readEntries(sessionFile)
			.filter(entry => entry.message?.role === "user")
			.map(entry => entry.message?.content);
		expect(users).toEqual(["ok-user", "failed-user", "recovered-user"]);
		expect(failures).toHaveLength(1);
	});

	describe("discardEntryDurably", () => {
		async function discardAfter(appendChildren: (manager: SessionManager) => string) {
			const { manager, sessionFile, sessionDir } = createFileSession();
			const priorId = manager.appendMessage(assistant("prior turn"));
			const discarded = assistant("");
			const discardedId = manager.appendMessage(discarded);
			const childId = appendChildren(manager);
			const usageBefore = manager.getUsageStatistics();
			await manager.discardEntryDurably(discardedId);
			await manager.close();
			const reloaded = await SessionManager.open(sessionFile, sessionDir);
			const branch = reloaded.getBranch();
			const marker = {
				type: "branch_summary",
				summary: "",
				details: { kind: "discarded-entry-branch", discardedEntryId: discardedId },
			};
			return { reloaded, branch, priorId, discarded, discardedId, childId, usageBefore, marker };
		}

		it("reparents metadata children and keeps billed usage", async () => {
			const r = await discardAfter(manager => manager.appendServiceTierChange(null));
			expect(r.branch.some(entry => entry.id === r.discardedId || entry.type === "model_usage")).toBe(false);
			expect(r.branch).toContainEqual(expect.objectContaining({ id: r.childId, parentId: r.priorId }));
			expect(r.reloaded.getEntries()).toContainEqual(
				expect.objectContaining({
					type: "model_usage",
					parentId: r.childId,
					provider: r.discarded.provider,
					model: r.discarded.model,
					usage: r.discarded.usage,
				}),
			);
			expect(r.branch.at(-1)).toMatchObject({ ...r.marker, parentId: r.childId });
			expect(r.reloaded.getUsageStatistics()).toEqual(r.usageBefore);
			await r.reloaded.close();
		});

		it("keeps content children off-branch behind a branch marker", async () => {
			const r = await discardAfter(manager => manager.appendMessage(user("preserve off branch")));
			const ids = r.reloaded.getEntries().map(entry => entry.id);
			expect(ids).toEqual(expect.arrayContaining([r.discardedId, r.childId]));
			expect(r.branch.some(entry => entry.id === r.discardedId || entry.id === r.childId)).toBe(false);
			expect(r.branch.at(-1)).toMatchObject({ ...r.marker, parentId: r.priorId });
			await r.reloaded.close();
		});
	});
});
