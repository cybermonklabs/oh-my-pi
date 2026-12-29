import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	MemorySessionStorage,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { parseJsonlLenient, TempDir } from "@oh-my-pi/pi-utils";

const tempDirs: TempDir[] = [];

afterEach(async () => {
	const removals = await Promise.allSettled(tempDirs.splice(0).map(dir => dir.remove()));
	const failures = removals.flatMap(removal => (removal.status === "rejected" ? [removal.reason] : []));
	if (failures.length > 0) throw new AggregateError(failures, "Failed to remove test temp dirs");
}, 15_000);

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

/**
 * Runs `action` and returns how many bytes node:fs's synchronous writers (`writeSync`, `writevSync`, `writeFileSync`,
 * `appendFileSync`) and `Bun.write()` wrote meanwhile into the file with inode `ino`. A write counts against the file
 * its target names when the call starts: bytes staged in a new file that is then renamed over the path do not count,
 * which the caller's inode check covers. Every spy is restored on return, also when `action`, a later spy, or another
 * spy's restore throws.
 */
async function bytesWrittenInto(ino: number, action: () => Promise<void>): Promise<number> {
	let bytes = 0;
	const targetsFile = (target: unknown): boolean => {
		try {
			if (typeof target === "number") return fs.fstatSync(target).ino === ino;
			if (typeof target === "string" || target instanceof URL || Buffer.isBuffer(target)) {
				return fs.statSync(target).ino === ino;
			}
			// A `Bun.file(path)` destination names its path.
			if (target instanceof Blob && "name" in target && typeof target.name === "string") {
				return fs.statSync(target.name).ino === ino;
			}
			return false;
		} catch {
			return false;
		}
	};
	const writeSync = fs.writeSync as (fd: number, ...rest: unknown[]) => number;
	const { writevSync, writeFileSync, appendFileSync } = fs;
	const bunWrite = Bun.write.bind(Bun) as (destination: unknown, ...rest: unknown[]) => Promise<number>;
	const restore = (spy: { mockRestore(): void }) => spy.mockRestore();
	using spies = new DisposableStack();
	spies.adopt(
		spyOn(fs, "writeSync").mockImplementation((fd: number, ...rest: unknown[]) => {
			const counted = targetsFile(fd);
			const written = writeSync(fd, ...rest);
			if (counted) bytes += written;
			return written;
		}),
		restore,
	);
	spies.adopt(
		spyOn(fs, "writevSync").mockImplementation((fd, buffers, position) => {
			const counted = targetsFile(fd);
			const written = writevSync(fd, buffers, position);
			if (counted) bytes += written;
			return written;
		}),
		restore,
	);
	spies.adopt(
		spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => {
			if (targetsFile(file)) bytes += typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;
			writeFileSync(file, data, options);
		}),
		restore,
	);
	spies.adopt(
		spyOn(fs, "appendFileSync").mockImplementation((file, data, options) => {
			if (targetsFile(file)) bytes += typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;
			appendFileSync(file, data, options);
		}),
		restore,
	);
	spies.adopt(
		spyOn(Bun, "write").mockImplementation(async (destination: unknown, ...rest: unknown[]) => {
			const counted = targetsFile(destination);
			const written = await bunWrite(destination, ...rest);
			if (counted) bytes += written;
			return written;
		}),
		restore,
	);
	await action();
	return bytes;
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
		/** Each manager is adopted by `managers`, so it closes on exit, also when an assertion or another close throws. */
		async function discardAfter(managers: AsyncDisposableStack, appendChildren: (manager: SessionManager) => string) {
			const { manager, sessionFile, sessionDir } = createFileSession();
			// Closing twice is harmless: the explicit close below still runs before the file is read back.
			managers.adopt(manager, opened => opened.close());
			const priorId = manager.appendMessage(assistant("prior turn"));
			const discarded = assistant("");
			const discardedId = manager.appendMessage(discarded);
			const childId = appendChildren(manager);
			const usageBefore = manager.getUsageStatistics();
			await manager.flush();
			const bytesBefore = fs.readFileSync(sessionFile, "utf8");
			const { ino: inodeBefore, size: sizeBefore } = fs.statSync(sessionFile);
			const bytesWritten = await bytesWrittenInto(inodeBefore, () => manager.discardEntryDurably(discardedId));
			// A staged replacement changes the inode; an in-place rewrite writes more bytes than the file gains.
			expect(fs.statSync(sessionFile).ino).toBe(inodeBefore);
			expect(bytesWritten).toBe(fs.statSync(sessionFile).size - sizeBefore);
			await manager.close();
			expect(fs.readFileSync(sessionFile, "utf8").slice(0, bytesBefore.length)).toBe(bytesBefore);
			const reloaded = managers.adopt(await SessionManager.open(sessionFile, sessionDir), opened => opened.close());
			const branch = reloaded.getBranch();
			const marker = {
				type: "branch_summary",
				summary: "",
				details: { kind: "discarded-entry-branch", discardedEntryId: discardedId },
			};
			return { reloaded, branch, priorId, discarded, discardedId, childId, usageBefore, marker };
		}

		it("appends instead of rewriting, carrying metadata children onto the new branch and keeping billed usage", async () => {
			await using managers = new AsyncDisposableStack();
			const r = await discardAfter(managers, manager => manager.appendServiceTierChange(null));
			expect(r.branch.some(entry => entry.id === r.discardedId || entry.id === r.childId)).toBe(false);
			expect(r.branch.some(entry => entry.type === "model_usage")).toBe(false);
			// The discarded turn stays in the journal off the branch and still carries its billed usage.
			expect(r.reloaded.getEntries()).toContainEqual(
				expect.objectContaining({
					id: r.discardedId,
					message: expect.objectContaining({
						provider: r.discarded.provider,
						model: r.discarded.model,
						usage: r.discarded.usage,
					}),
				}),
			);
			expect(r.branch.slice(-2)).toMatchObject([
				{ ...r.marker, parentId: r.priorId },
				{ type: "service_tier_change", serviceTier: null },
			]);
			expect(r.reloaded.getUsageStatistics()).toEqual(r.usageBefore);
		}, 15_000);

		it("keeps content children off-branch behind a branch marker", async () => {
			await using managers = new AsyncDisposableStack();
			const r = await discardAfter(managers, manager => manager.appendMessage(user("preserve off branch")));
			const ids = r.reloaded.getEntries().map(entry => entry.id);
			expect(ids).toEqual(expect.arrayContaining([r.discardedId, r.childId]));
			expect(r.branch.some(entry => entry.id === r.discardedId || entry.id === r.childId)).toBe(false);
			expect(r.branch.at(-1)).toMatchObject({ ...r.marker, parentId: r.priorId });
		});

		it("keeps sampling overrides off-branch when a discard must recover by appending", async () => {
			const storage = new MemorySessionStorage();
			const manager = SessionManager.create("/cwd", "/sessions", storage);
			await manager.ensureOnDisk();
			const sessionFile = manager.getSessionFile();
			if (!sessionFile) throw new Error("Expected a persisted session file path");
			manager.appendMessage(assistant("prior turn"));
			const discardedId = manager.appendMessage(assistant("discarded turn"));
			manager.appendSamplingChange({ temperature: 0.2 });
			const failure = new Error("synthetic full rewrite failure");
			const atomic = spyOn(storage, "writeTextAtomic").mockRejectedValue(failure);
			const sync = spyOn(storage, "writeTextSync").mockImplementation(() => {
				throw failure;
			});
			try {
				await manager.discardEntryDurably(discardedId);
				const markerId = manager.getLeafId();
				const laterId = manager.appendMessage(user("after discard"));
				const reloaded = await SessionManager.open(sessionFile, "/sessions", storage, {
					suppressBreadcrumb: true,
				});
				try {
					expect(reloaded.getSamplingOverrides()).toEqual({ temperature: 0.2 });
					expect(reloaded.getLeafId()).toBe(laterId);
					expect(
						reloaded.getBranch().some(entry => entry.id === discardedId || entry.type === "sampling_change"),
					).toBe(false);
					expect(reloaded.getEntries().findLast(entry => entry.type === "sampling_change")).toMatchObject({
						parentId: markerId,
						activeLeafId: markerId,
					});
				} finally {
					await reloaded.close();
				}
			} finally {
				atomic.mockRestore();
				sync.mockRestore();
				await manager.close();
			}
		});
	});

	it("discards an entry by appending alone, so a restart sees it while full rewrites fail", async () => {
		const storage = new MemorySessionStorage();
		const manager = SessionManager.create("/cwd", "/sessions", storage);
		await manager.ensureOnDisk();
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file path");

		const priorId = manager.appendMessage(assistant("prior turn"));
		const discardedId = manager.appendMessage(assistant("discarded turn"));
		manager.appendServiceTierChange(null);
		const fullRewriteFailure = new Error("synthetic full rewrite failure");
		const atomic = spyOn(storage, "writeTextAtomic").mockRejectedValue(fullRewriteFailure);
		const sync = spyOn(storage, "writeTextSync").mockImplementation(() => {
			throw fullRewriteFailure;
		});
		let markerId: string | undefined;
		let laterId: string | undefined;
		try {
			await manager.discardEntryDurably(discardedId);
			markerId = manager.getBranch().find(entry => entry.type === "branch_summary")?.id;
			laterId = manager.appendMessage({ role: "user", content: "after discard", timestamp: Date.now() });
		} finally {
			atomic.mockRestore();
			sync.mockRestore();
		}

		const reloaded = await SessionManager.open(sessionFile, "/sessions", storage, { suppressBreadcrumb: true });
		try {
			const branch = reloaded.getBranch();
			expect(branch.some(entry => entry.id === discardedId)).toBe(false);
			expect(branch.map(entry => entry.type)).toEqual([
				"message",
				"branch_summary",
				"service_tier_change",
				"message",
			]);
			expect(branch.map(entry => entry.id)).toEqual([priorId, markerId, expect.any(String), laterId]);
		} finally {
			await reloaded.close();
			await manager.close().catch(() => undefined);
		}
	});

	it("does not carry a failed append recovery into the first append after switching sessions", async () => {
		class FailingAppendStorage extends MemorySessionStorage {
			failNextAppend = false;

			override appendSync(path: string, chunk: string): void {
				if (this.failNextAppend) {
					this.failNextAppend = false;
					throw new Error("synthetic append failure");
				}
				super.appendSync(path, chunk);
			}
		}

		const storage = new FailingAppendStorage();
		const manager = SessionManager.create("/cwd", "/sessions", storage);
		await manager.ensureOnDisk();
		storage.failNextAppend = true;
		manager.appendMessage({ role: "user", content: "lost in the old session", timestamp: Date.now() });

		const replacement = SessionManager.create("/cwd", "/sessions", storage);
		await replacement.ensureOnDisk();
		const replacementFile = replacement.getSessionFile();
		if (!replacementFile) throw new Error("Expected replacement session file");
		await replacement.close();

		await manager.setSessionFile(replacementFile);
		const fullRewrite = spyOn(storage, "writeTextSync");
		try {
			manager.appendMessage({ role: "user", content: "first turn in the new session", timestamp: Date.now() });
			expect(fullRewrite).not.toHaveBeenCalled();
		} finally {
			fullRewrite.mockRestore();
			await manager.close().catch(() => undefined);
		}
	});
});
