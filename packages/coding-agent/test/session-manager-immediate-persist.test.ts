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

function makeTempDir(prefix: string): string {
	const dir = TempDir.createSync(prefix);
	tempDirs.push(dir);
	return dir.path();
}

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
});

function assistantMessage(text: string) {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected built-in anthropic model to exist");
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

function toolResultMessage(toolCallId: string, toolName: string, text: string) {
	return {
		role: "toolResult" as const,
		toolCallId,
		toolName,
		content: [{ type: "text" as const, text }],
		isError: false,
		timestamp: Date.now(),
	};
}

function readJsonl(file: string): Array<Record<string, unknown>> {
	return fs
		.readFileSync(file, "utf8")
		.trimEnd()
		.split("\n")
		.filter(Boolean)
		.map(line => JSON.parse(line) as Record<string, unknown>)
		.filter(entry => entry.type !== "title");
}

function messageRole(entry: Record<string, unknown>): string | undefined {
	const message = entry.message;
	if (!message || typeof message !== "object") return undefined;
	if (!("role" in message) || typeof message.role !== "string") return undefined;
	return message.role;
}

function messageContent(entry: Record<string, unknown>): unknown {
	const message = entry.message;
	if (!message || typeof message !== "object") return undefined;
	if (!("content" in message)) return undefined;
	return message.content;
}

function entryKind(entry: Record<string, unknown>): string {
	if (entry.type === "message") return messageRole(entry) ?? "message";
	if (entry.type === "custom") {
		return `custom:${typeof entry.customType === "string" ? entry.customType : ""}`;
	}
	return typeof entry.type === "string" ? entry.type : "unknown";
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
function sessionWithWrittenLine(prefix: string, storage?: FileSessionStorage) {
	const cwd = makeTempDir(prefix);
	const manager = SessionManager.create(cwd, path.join(cwd, "sessions"), storage);
	// The first assistant message writes the whole file; the entry after it is an append.
	const seedId = manager.appendMessage(assistantMessage("seed"));
	const firstId = manager.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
	const sessionFile = manager.getSessionFile();
	if (!sessionFile) throw new Error("Expected session file");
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
	it("makes completed entries visible on disk without a microtask or flush", () => {
		const cwd = makeTempDir("@pi-immediate-cwd-");
		const sessionDir = path.join(cwd, "sessions");
		const manager = SessionManager.create(cwd, sessionDir);
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file path");

		manager.appendMessage({ role: "user", content: "queued before assistant", timestamp: Date.now() });
		expect(fs.existsSync(sessionFile)).toBe(false);

		// First assistant materializes the file via the synchronous rewrite path.
		manager.appendMessage(assistantMessage("hello"));
		expect(fs.existsSync(sessionFile)).toBe(true);

		let entries = readJsonl(sessionFile);
		expect(entries).toHaveLength(3);
		expect(messageRole(entries[1] ?? {})).toBe("user");
		expect(messageRole(entries[2] ?? {})).toBe("assistant");

		// Hot-path appends must land in the OS page cache before the call returns.
		// A software crash (SIGKILL / OOM / hard abort) after append and before the
		// next event-loop turn must not drop them.
		manager.appendMessage({ role: "user", content: "written immediately", timestamp: Date.now() });
		entries = readJsonl(sessionFile);
		expect(entries).toHaveLength(4);
		expect(messageRole(entries[3] ?? {})).toBe("user");
		expect(messageContent(entries[3] ?? {})).toBe("written immediately");

		manager.appendMessage(assistantMessage("second turn"));
		manager.appendCustomEntry("tool_execution_start", {
			toolCallId: "call-1",
			toolName: "bash",
			args: { command: "echo hi" },
		});
		manager.appendMessage(toolResultMessage("call-1", "bash", "hi"));

		entries = readJsonl(sessionFile);
		expect(entries.map(entryKind)).toEqual([
			"session",
			"user",
			"assistant",
			"user",
			"assistant",
			"custom:tool_execution_start",
			"toolResult",
		]);
	});

	it("reopens post-checkpoint user/assistant/tool events after a crash-equivalent snapshot", async () => {
		const cwd = makeTempDir("@pi-crash-reopen-cwd-");
		const sessionDir = path.join(cwd, "sessions");
		const manager = SessionManager.create(cwd, sessionDir);
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file path");

		// Durable checkpoint: materialize, then snapshot bytes.
		manager.appendMessage({ role: "user", content: "checkpoint user", timestamp: Date.now() });
		manager.appendMessage(assistantMessage("checkpoint assistant"));
		const checkpointBytes = fs.readFileSync(sessionFile);
		const checkpointKinds = parseJsonlLenient<Record<string, unknown>>(checkpointBytes.toString("utf8"))
			.filter(entry => entry.type !== "title")
			.map(entryKind);
		expect(checkpointKinds).toEqual(["session", "user", "assistant"]);

		// Completed events after the checkpoint — no flushSync, no await, no close.
		manager.appendMessage({ role: "user", content: "post-checkpoint user", timestamp: Date.now() });
		manager.appendMessage(assistantMessage("post-checkpoint assistant"));
		manager.appendCustomEntry("tool_execution_start", {
			toolCallId: "call-post",
			toolName: "read",
			args: { path: "README.md" },
		});
		manager.appendMessage(toolResultMessage("call-post", "read", "# readme"));

		// Crash equivalent: only bytes already on disk survive. Copy without yielding
		// to microtasks and reopen from that snapshot in a fresh manager.
		const crashPath = path.join(cwd, "crashed-session.jsonl");
		fs.writeFileSync(crashPath, fs.readFileSync(sessionFile));

		const reopened = await SessionManager.open(crashPath);
		const reopenedKinds = reopened.getEntries().map(entry => {
			if (entry.type === "message") return entry.message.role;
			if (entry.type === "custom") return `custom:${entry.customType}`;
			return entry.type;
		});
		expect(reopenedKinds).toEqual([
			"user",
			"assistant",
			"user",
			"assistant",
			"custom:tool_execution_start",
			"toolResult",
		]);

		const postUser = reopened
			.getEntries()
			.find(
				entry =>
					entry.type === "message" &&
					entry.message.role === "user" &&
					entry.message.content === "post-checkpoint user",
			);
		expect(postUser).toBeDefined();
		const toolResult = reopened
			.getEntries()
			.find(
				entry =>
					entry.type === "message" &&
					entry.message.role === "toolResult" &&
					entry.message.toolCallId === "call-post",
			);
		expect(toolResult).toBeDefined();
	});

	it("rewrites a malformed resumed tail before appending another entry", async () => {
		const cwd = makeTempDir("@pi-malformed-tail-cwd-");
		const manager = SessionManager.create(cwd, path.join(cwd, "sessions"));
		manager.appendMessage(assistantMessage("seed"));
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected session file");
		await manager.close();

		fs.appendFileSync(sessionFile, '{"type":"message","id":"torn","message":{"role":"user","content":"lost');
		const resumed = await SessionManager.open(sessionFile);
		resumed.appendMessage({ role: "user", content: "after resume", timestamp: Date.now() });

		const entries = readJsonl(sessionFile);
		expect(entries.map(entryKind)).toEqual(["session", "assistant", "user"]);
		expect(messageContent(entries[2] ?? {})).toBe("after resume");
		await resumed.close();
	});

	// If this regresses, a session resumed while its previous process was still closing resumes the next time on
	// that process's exit marker instead of the branch the resumed session went on with, losing its newest entries:
	// a full rewrite after the marker landed moves it past the resumed session's entries, and a load takes the last
	// entry of the file as the leaf.
	it("resumes the resumed session's branch after its previous process appended an exit marker", async () => {
		const cwd = makeTempDir("@pi-previous-exit-cwd-");
		const previous = SessionManager.create(cwd, path.join(cwd, "sessions"));
		const seedId = previous.appendMessage(assistantMessage("seed"));
		const sessionFile = previous.getSessionFile();
		if (!sessionFile) throw new Error("Expected session file");
		await previous.flush();

		const resumed = await SessionManager.open(sessionFile);
		const exitId = previous.appendCustomEntry("session_exit", { reason: "dispose", kind: "normal" });
		await previous.close();
		const promptId = resumed.appendMessage({ role: "user", content: "after resume", timestamp: Date.now() });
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
		const cwd = makeTempDir("@pi-title-after-exit-cwd-");
		const previous = SessionManager.create(cwd, path.join(cwd, "sessions"));
		const seedId = previous.appendMessage(assistantMessage("seed"));
		const firstId = previous.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
		const sessionFile = previous.getSessionFile();
		if (!sessionFile) throw new Error("Expected session file");
		await previous.flush();

		const resumed = await SessionManager.open(sessionFile);
		const promptId = resumed.appendMessage({ role: "user", content: "after resume", timestamp: Date.now() });
		const answerId = resumed.appendMessage(assistantMessage("answer"));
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
		const { manager, sessionFile, seedId, firstId } = sessionWithWrittenLine("@pi-title-same-size-cwd-");
		const before = fs.readFileSync(sessionFile, "utf8");
		const promptId = manager.appendMessage({ role: "user", content: "before the rewrite", timestamp: Date.now() });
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
		const { manager, sessionFile, seedId, firstId } = sessionWithWrittenLine("@pi-foreign-torn-cwd-");
		fs.appendFileSync(sessionFile, '{"type":"custom","id":"torn"');
		const nextId = manager.appendMessage({ role: "user", content: "after the torn line", timestamp: Date.now() });
		await manager.close();

		const reopened = await SessionManager.open(sessionFile);
		expect(orderAndBranch(reopened)).toEqual({ order: [seedId, firstId, nextId], branch: [seedId, firstId, nextId] });
		await reopened.close();
	});

	// If this regresses, an entry another writer appended under a parent this session does not hold ends the file
	// after the session's next full rewrite, and the next resume lands on it instead of the session's branch.
	it("keeps another writer's entry whose parent the session does not hold ahead of the session's next entry", async () => {
		const { manager, sessionFile, seedId, firstId } = sessionWithWrittenLine("@pi-foreign-orphan-cwd-");
		fs.appendFileSync(sessionFile, foreignLine("orphan", "not-in-this-session"));
		const nextId = manager.appendMessage({ role: "user", content: "after the orphan", timestamp: Date.now() });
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
		const { manager, sessionFile, seedId, firstId } = sessionWithWrittenLine("@pi-foreign-race-cwd-", storage);
		fs.appendFileSync(sessionFile, foreignLine("before-read", firstId));
		storage.afterRead = file => fs.appendFileSync(file, foreignLine("after-read", "before-read"));
		const nextId = manager.appendMessage({ role: "user", content: "after the race", timestamp: Date.now() });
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
		const { manager, sessionFile, seedId, firstId } = sessionWithWrittenLine(
			"@pi-foreign-race-rewrite-cwd-",
			storage,
		);
		const before = fs.readFileSync(sessionFile, "utf8");
		const firstLine = before.slice(before.lastIndexOf("\n", before.length - 2) + 1);
		const appended = foreignLine("before-read", firstId);
		fs.appendFileSync(sessionFile, appended);
		// The same bytes past the session's last line, which is replaced by another line of its size.
		const swapped = foreignLineOfSize("swap", seedId, Buffer.byteLength(firstLine));
		storage.afterRead = file =>
			fs.writeFileSync(file, `${before.slice(0, before.length - firstLine.length)}${swapped}${appended}`);
		const nextId = manager.appendMessage({ role: "user", content: "after the rewrite", timestamp: Date.now() });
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
			const { manager, sessionFile, seedId, firstId } = sessionWithWrittenLine("@pi-foreign-replaced-cwd-");
			const before = fs.readFileSync(sessionFile, "utf8");
			const firstLine = before.slice(before.lastIndexOf("\n", before.length - 2) + 1);
			const promptId = manager.appendMessage({
				role: "user",
				content: "before the replacement",
				timestamp: Date.now(),
			});
			const promptLine = fs.readFileSync(sessionFile, "utf8").slice(before.length);
			const replacement = content({ before, firstLine, promptLine, seedId, firstId });
			if (inPlace) {
				fs.writeFileSync(sessionFile, replacement);
			} else {
				fs.writeFileSync(`${sessionFile}.other`, replacement);
				fs.renameSync(`${sessionFile}.other`, sessionFile);
			}
			const nextId = manager.appendMessage({
				role: "user",
				content: "after the replacement",
				timestamp: Date.now(),
			});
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
		const cwd = makeTempDir("@pi-corrupt-header-cwd-");
		const sessionFile = path.join(cwd, "corrupt-session.jsonl");
		const original = [
			"{broken header",
			JSON.stringify({
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: "2026-08-27T00:00:00.000Z",
				message: { role: "user", content: "recover me", timestamp: 0 },
			}),
			"",
		].join("\n");
		fs.writeFileSync(sessionFile, original);
		const originalBytes = fs.readFileSync(sessionFile);

		await expect(SessionManager.open(sessionFile, undefined, undefined, { initialCwd: cwd })).rejects.toThrow(
			"session header is missing or malformed",
		);
		expect(fs.readFileSync(sessionFile)).toEqual(originalBytes);
	});

	it("keeps pre-assistant sessions out of history during shutdown", async () => {
		const cwd = makeTempDir("@pi-empty-session-cwd-");
		const sessionDir = path.join(cwd, "sessions");
		const manager = SessionManager.create(cwd, sessionDir);
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file path");

		manager.flushSync();
		await manager.close();

		expect(fs.existsSync(sessionFile)).toBe(false);
		expect(await SessionManager.list(cwd, sessionDir)).toHaveLength(0);

		manager.appendMessage({ role: "user", content: "queued before assistant", timestamp: Date.now() });
		manager.flushSync();

		expect(fs.existsSync(sessionFile)).toBe(false);
		expect(await SessionManager.list(cwd, sessionDir)).toHaveLength(0);
	});

	it("lets explicit rewrites materialize pre-assistant entries", async () => {
		const cwd = makeTempDir("@pi-explicit-rewrite-cwd-");
		const sessionDir = path.join(cwd, "sessions");
		const manager = SessionManager.create(cwd, sessionDir);
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file path");

		manager.appendMessage({ role: "user", content: "persist me", timestamp: Date.now() });
		await manager.rewriteEntries();

		expect(fs.existsSync(sessionFile)).toBe(true);
		const entries = readJsonl(sessionFile);
		expect(entries).toHaveLength(2);
		expect(messageRole(entries[1] ?? {})).toBe("user");
		expect(messageContent(entries[1] ?? {})).toBe("persist me");
	});

	it("makes fenced appends durable while an atomic rewrite is paused", async () => {
		// H1: in-place atomic fence used to mark entries dirty and return without
		// writing. A crash before the paused publish resumed lost every fenced
		// completed event. Superseding with #rewriteSynchronously must put them
		// on disk before append returns, and the abandoned atomic must not clobber.
		class PausedRewriteStorage extends MemorySessionStorage {
			readonly rewriteStarted = Promise.withResolvers<void>();
			readonly allowRewrite = Promise.withResolvers<void>();
			guardRejections = 0;

			override async writeTextAtomic(
				filePath: string,
				content: string,
				options?: WriteTextAtomicOptions,
			): Promise<void> {
				this.rewriteStarted.resolve();
				await this.allowRewrite.promise;
				if (options?.commitGuard && !options.commitGuard()) {
					this.guardRejections++;
					return;
				}
				this.writeTextSync(filePath, content);
			}
		}

		const storage = new PausedRewriteStorage();
		const manager = SessionManager.create("/cwd", "/sessions", storage);
		manager.appendMessage(assistantMessage("seed"));
		await manager.flush();
		manager.appendMessage({ role: "user", content: "checkpoint", timestamp: Date.now() });
		await manager.flush();

		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected session file");

		const rewrite = manager.rewriteEntries();
		await storage.rewriteStarted.promise;

		manager.appendMessage({ role: "user", content: "fenced-user", timestamp: Date.now() });
		manager.appendMessage(assistantMessage("fenced-assistant"));
		manager.appendCustomEntry("tool_execution_start", {
			toolCallId: "fenced-call",
			toolName: "bash",
		});
		manager.appendMessage(toolResultMessage("fenced-call", "bash", "hi"));

		// Crash-equivalent while the atomic is still paused: only storage bytes survive.
		const crashKinds = parseJsonlLenient<Record<string, unknown>>(await storage.readText(sessionFile))
			.filter(entry => entry.type !== "title")
			.map(entryKind);
		expect(crashKinds).toEqual([
			"session",
			"assistant",
			"user",
			"user",
			"assistant",
			"custom:tool_execution_start",
			"toolResult",
		]);

		storage.allowRewrite.resolve();
		await rewrite;
		await manager.flush();

		const afterKinds = parseJsonlLenient<Record<string, unknown>>(await storage.readText(sessionFile))
			.filter(entry => entry.type !== "title")
			.map(entryKind);
		// Fenced events remain after the paused atomic settles (commitGuard may
		// reject a stale body, or a superseding rewrite already owns the file).
		expect(afterKinds).toEqual(crashKinds);
	});

	it("replaces a paused rewrite with a synchronous full write on file storage", async () => {
		// File storage writes a full body before writeLinesSync returns, so an entry recorded while a rewrite is
		// paused still supersedes that rewrite at once. Stores that defer their publishes (SQL, Redis) let the entry
		// wait for the rewrite instead: sql-session-storage-manager.test.ts covers them.
		const cwd = makeTempDir("@pi-file-paused-rewrite-");
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(cwd, path.join(cwd, "sessions"), storage);
		manager.appendMessage(assistantMessage("seed"));
		await manager.flush();
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected session file");

		const rewriteStarted = Promise.withResolvers<void>();
		const allowRewrite = Promise.withResolvers<void>();
		const writeLinesAtomic = storage.writeLinesAtomic.bind(storage);
		storage.writeLinesAtomic = async (filePath, lines, options) => {
			rewriteStarted.resolve();
			await allowRewrite.promise;
			return writeLinesAtomic(filePath, lines, options);
		};
		let synchronousWrites = 0;
		const writeLinesSync = storage.writeLinesSync.bind(storage);
		storage.writeLinesSync = (filePath, lines, options) => {
			synchronousWrites++;
			writeLinesSync(filePath, lines, options);
		};

		const rewrite = manager.rewriteEntries();
		await rewriteStarted.promise;
		manager.appendMessage({ role: "user", content: "fenced-user", timestamp: Date.now() });
		const whilePaused = { synchronousWrites, kinds: readJsonl(sessionFile).map(entryKind) };
		allowRewrite.resolve();
		await rewrite;
		await manager.flush();

		expect({ whilePaused, after: readJsonl(sessionFile).map(entryKind) }).toEqual({
			whilePaused: { synchronousWrites: 1, kinds: ["session", "assistant", "user"] },
			after: ["session", "assistant", "user"],
		});
	});

	it("alerts once and retries all in-memory entries after a transient write failure", () => {
		const cwd = makeTempDir("@pi-write-fail-cwd-");
		const sessionDir = path.join(cwd, "sessions");
		const manager = SessionManager.create(cwd, sessionDir);
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected session file");

		manager.appendMessage(assistantMessage("seed"));
		manager.appendMessage({ role: "user", content: "ok-user", timestamp: Date.now() });

		const writeSpy = spyOn(fs, "writeSync").mockImplementation(() => {
			throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
		});
		const failures: Error[] = [];
		manager.onPersistenceError(error => {
			failures.push(error);
		});

		try {
			expect(() =>
				manager.appendMessage({ role: "user", content: "failed-user", timestamp: Date.now() }),
			).not.toThrow();
			expect(() => manager.flushSync()).toThrow("ENOSPC");
			expect(failures).toHaveLength(1);

			writeSpy.mockRestore();
			expect(() =>
				manager.appendMessage({ role: "user", content: "recovered-user", timestamp: Date.now() }),
			).not.toThrow();
			expect(() => manager.flushSync()).not.toThrow();

			const users = readJsonl(sessionFile)
				.filter(entry => entry.type === "message" && messageRole(entry) === "user")
				.map(entry => messageContent(entry));
			expect(users).toEqual(["ok-user", "failed-user", "recovered-user"]);
			expect(failures).toHaveLength(1);
		} finally {
			writeSpy.mockRestore();
		}
	});

	it("reparents metadata children and keeps billed usage when durably discarding an entry", async () => {
		const cwd = makeTempDir("@pi-discard-metadata-cwd-");
		const sessionDir = path.join(cwd, "sessions");
		const manager = SessionManager.create(cwd, sessionDir);
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file path");

		const priorId = manager.appendMessage(assistantMessage("prior turn"));
		const discarded = assistantMessage("");
		const discardedId = manager.appendMessage(discarded);
		const serviceTierId = manager.appendServiceTierChange(null);
		const usageBefore = manager.getUsageStatistics();
		await manager.discardEntryDurably(discardedId);
		await manager.close();

		const reloaded = await SessionManager.open(sessionFile, sessionDir);
		const branch = reloaded.getBranch();
		expect(branch.some(entry => entry.id === discardedId)).toBe(false);
		expect(branch).toContainEqual(expect.objectContaining({ id: serviceTierId, parentId: priorId }));
		expect(branch.some(entry => entry.type === "model_usage")).toBe(false);
		expect(reloaded.getEntries()).toContainEqual(
			expect.objectContaining({
				type: "model_usage",
				parentId: serviceTierId,
				provider: discarded.provider,
				model: discarded.model,
				usage: discarded.usage,
			}),
		);
		expect(branch.at(-1)).toMatchObject({
			type: "branch_summary",
			summary: "",
			details: { kind: "discarded-entry-branch", discardedEntryId: discardedId },
			parentId: serviceTierId,
		});
		expect(reloaded.getUsageStatistics()).toEqual(usageBefore);
		await reloaded.close();
	});

	it("persists a branch marker when a discarded entry has content children", async () => {
		const cwd = makeTempDir("@pi-discard-content-cwd-");
		const sessionDir = path.join(cwd, "sessions");
		const manager = SessionManager.create(cwd, sessionDir);
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file path");

		const priorId = manager.appendMessage(assistantMessage("prior turn"));
		const discardedId = manager.appendMessage(assistantMessage(""));
		const contentChildId = manager.appendMessage({
			role: "user",
			content: "preserve off branch",
			timestamp: Date.now(),
		});
		await manager.discardEntryDurably(discardedId);
		await manager.close();

		const reloaded = await SessionManager.open(sessionFile, sessionDir);
		const branch = reloaded.getBranch();
		expect(reloaded.getEntries()).toContainEqual(expect.objectContaining({ id: discardedId }));
		expect(reloaded.getEntries()).toContainEqual(expect.objectContaining({ id: contentChildId }));
		expect(branch.some(entry => entry.id === discardedId || entry.id === contentChildId)).toBe(false);
		expect(branch.at(-1)).toMatchObject({
			type: "branch_summary",
			summary: "",
			details: { kind: "discarded-entry-branch", discardedEntryId: discardedId },
			parentId: priorId,
		});
		await reloaded.close();
	});
});
