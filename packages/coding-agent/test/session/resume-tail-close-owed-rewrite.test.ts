/**
 * A session read from its newest compaction's cut on that owes a rewrite when it closes: a header change (a task cache
 * key, a workspace root), or an in-place edit, whose rewrite could not read the entries before the cut. The close
 * writes the wanted state whole, so it reads those entries first, and that read counts once in
 * `SessionManager.historyFallbacks` under `CLOSE_OWED_REWRITE_READ`. A session whose only debt is the one its read of
 * those entries owes (a reply there that a load sanitizes) writes nothing at close: the next load owes it again.
 */
import { afterEach, beforeEach, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import { CLOSE_OWED_REWRITE_READ, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	assistant,
	declareResumeExtensions,
	deterministic,
	generateEveryKindSession,
	KiB,
	openFullReference,
	pathSince,
	REOPEN_IDS,
	shapeOf,
	user,
} from "./resume-tail-fixture";

let dir: TempDir;

beforeEach(() => {
	dir = TempDir.createSync("@omp-resume-tail-close-owed-rewrite-");
});

afterEach(() => {
	vi.restoreAllMocks();
	dir.removeSync();
});

/** The next chunked read of `storage` fails with an I/O error; the reads after it go through. */
function failNextRead(storage: FileSessionStorage): void {
	const readChunks = storage.readChunks.bind(storage);
	let failNext = true;
	spyOn(storage, "readChunks").mockImplementation(((...args: Parameters<typeof readChunks>) => {
		if (failNext) {
			failNext = false;
			throw new Error("EIO: i/o error, read");
		}
		return readChunks(...args);
	}) as typeof readChunks);
}

/**
 * A session of about 1.1 MB at a new file under `dir` whose entries before its compaction's cut hold a GitHub Copilot
 * reply with a native replay payload, which a load strips; written through `SessionManager` on file storage. Write it
 * while {@link deterministic}.
 */
async function copilotReplyBeforeTheCut(dir: string): Promise<string> {
	await declareResumeExtensions(dir);
	const manager = SessionManager.create(dir, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
	manager.appendModelChange("anthropic/claude-opus-5-5");
	await manager.ensureOnDisk();
	const file = manager.getSessionFile()!;
	manager.appendMessage(user("a request a Copilot model answers"));
	manager.appendMessage({
		...assistant("a Copilot answer", "github-copilot"),
		providerPayload: { type: "openaiResponsesHistory", items: [] },
	});
	const padded: string[] = [];
	for (let n = 0; fs.statSync(file).size < 1100 * KiB; n++) {
		padded.push(
			manager.appendMessage(
				n % 2 === 0
					? user(`request ${n} ${"r".repeat(3800)}`)
					: assistant(`answer ${n} ${"a".repeat(3700)}`, "anthropic"),
			),
		);
	}
	manager.appendCompaction("summary", undefined, padded.at(-10)!, 1000);
	manager.appendMessage(user("the last request"));
	manager.appendMessage(assistant("the last answer", "anthropic"));
	await manager.close();
	return file;
}

it("reads the entries before the cut once, counted, to write at close a rewrite a partial session owes", async () => {
	const undoGenerate = deterministic();
	const { file } = await generateEveryKindSession(dir.path());
	undoGenerate();
	const undo = deterministic(REOPEN_IDS);
	try {
		const storage = new FileSessionStorage();
		const before = { ...SessionManager.transcriptLoads };
		const manager = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
		expect(pathSince(before)).toBe("partial");

		// The header change owes a whole rewrite, which reads the entries before the cut first; that read fails once.
		failNextRead(storage);
		expect(
			await manager.setTaskPromptCacheKey("task-key").then(
				() => undefined,
				(error: unknown) => error,
			),
		).toBeInstanceOf(Error);
		expect(manager.isHistoryLoaded()).toBe(false);

		const reads = SessionManager.historyFallbacks[CLOSE_OWED_REWRITE_READ] ?? 0;
		await manager.close();
		expect(SessionManager.historyFallbacks[CLOSE_OWED_REWRITE_READ] ?? 0).toBe(reads + 1);
		expect(manager.isHistoryLoaded()).toBe(true);

		// The store holds the wanted state: the header change, and every entry a full read gives as the manager holds.
		const stored = await Bun.file(file).text();
		const full = await openFullReference(file, dir.path(), stored);
		try {
			expect(full.getHeader()?.taskPromptCacheKey).toBe("task-key");
			expect(shapeOf(full.getEntries())).toEqual(shapeOf(manager.getEntries()));
		} finally {
			await full.close();
		}
	} finally {
		undo();
	}
});

it("writes at close a workspace root added while the entries before the cut could not be read for its rewrite", async () => {
	const undoGenerate = deterministic();
	const { file } = await generateEveryKindSession(dir.path());
	undoGenerate();
	const undo = deterministic(REOPEN_IDS);
	try {
		const storage = new FileSessionStorage();
		const before = { ...SessionManager.transcriptLoads };
		const manager = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
		expect(pathSince(before)).toBe("partial");
		const root = dir.join("another-root");
		fs.mkdirSync(root);

		// The new root changes the header, which only a whole rewrite carries, and that rewrite reads the entries before
		// the cut first; that read fails once.
		failNextRead(storage);
		expect(
			await manager.addWorkspaceDirectory(root).then(
				() => undefined,
				(error: unknown) => error,
			),
		).toBeInstanceOf(Error);
		expect(manager.isHistoryLoaded()).toBe(false);
		const roots = manager.getAdditionalDirectories();
		expect(roots).toHaveLength(1);

		const reads = SessionManager.historyFallbacks[CLOSE_OWED_REWRITE_READ] ?? 0;
		await manager.close();
		const closeReads = (SessionManager.historyFallbacks[CLOSE_OWED_REWRITE_READ] ?? 0) - reads;

		// A full read of the store gives the header with the new root, and every entry as the manager holds them.
		const full = await openFullReference(file, dir.path(), await Bun.file(file).text());
		try {
			expect(full.getHeader()?.additionalDirectories).toEqual(roots);
			expect(shapeOf(full.getEntries())).toEqual(shapeOf(manager.getEntries()));
		} finally {
			await full.close();
		}
		expect(closeReads).toBe(1);
	} finally {
		undo();
	}
});

it("writes at close, after one counted read of the entries before the cut, an edit whose rewriteEntries() that read refused", async () => {
	const undoGenerate = deterministic();
	const { file } = await generateEveryKindSession(dir.path());
	undoGenerate();
	const undo = deterministic(REOPEN_IDS);
	try {
		const storage = new FileSessionStorage();
		const before = { ...SessionManager.transcriptLoads };
		const manager = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
		expect(pathSince(before)).toBe("partial");
		const opened = await Bun.file(file).bytes();

		// An entry the partial open read, edited in place; the edit owes nothing until rewriteEntries() asks for it.
		const leaf = manager.getLeafId()!;
		const edited = [{ type: "text" as const, text: "the last answer, edited in place" }];
		manager.updateEntryBody(leaf, entry => {
			if (entry.type !== "message" || entry.message.role !== "assistant")
				throw new Error("Expected the last answer");
			entry.message.content = edited;
		});

		// The rewrite reads the entries before the cut first; that read fails once, and the store is left as it was.
		failNextRead(storage);
		expect(
			await manager.rewriteEntries().then(
				() => undefined,
				(error: unknown) => error,
			),
		).toMatchObject({ message: "EIO: i/o error, read" });
		expect(manager.isHistoryLoaded()).toBe(false);
		expect(Buffer.from(await Bun.file(file).bytes()).equals(Buffer.from(opened))).toBe(true);

		const reads = SessionManager.historyFallbacks[CLOSE_OWED_REWRITE_READ] ?? 0;
		const loads = SessionManager.transcriptLoads.history;
		await manager.close();
		const closeReads = (SessionManager.historyFallbacks[CLOSE_OWED_REWRITE_READ] ?? 0) - reads;
		const closeLoads = SessionManager.transcriptLoads.history - loads;

		// A full read of the store gives the edited entry, and every entry as the manager holds them.
		const full = await openFullReference(file, dir.path(), await Bun.file(file).text());
		try {
			expect(full.getEntry(leaf)).toMatchObject({ message: { content: edited } });
			expect(shapeOf(full.getEntries())).toEqual(shapeOf(manager.getEntries()));
		} finally {
			await full.close();
		}
		expect({ closeReads, closeLoads }).toEqual({ closeReads: 1, closeLoads: 1 });
	} finally {
		undo();
	}
});

it("writes nothing at the close of a partial session whose only debt is the sanitize its read of the entries before the cut owes", async () => {
	const undoGenerate = deterministic();
	const file = await copilotReplyBeforeTheCut(dir.path());
	undoGenerate();
	const undo = deterministic(REOPEN_IDS);
	try {
		const before = { ...SessionManager.transcriptLoads };
		const manager = await SessionManager.open(file, dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		// A partial open reads no entry a load would sanitize: the open owes nothing.
		expect(pathSince(before)).toBe("partial");

		// The entries before the cut hold the Copilot reply's replay payload, which their read strips: that read owes the
		// rewrite that drops it from the store, and nothing else is owed.
		await manager.loadHistory();
		const owedAfterRead = !manager.captureState().owedNothing;
		const stored = await Bun.file(file).bytes();
		await manager.close();

		expect({
			historyLoaded: manager.isHistoryLoaded(),
			owedAfterRead,
			payloadStored: Buffer.from(stored).includes('"openaiResponsesHistory"'),
			unchanged: Buffer.from(await Bun.file(file).bytes()).equals(Buffer.from(stored)),
		}).toEqual({ historyLoaded: true, owedAfterRead: true, payloadStored: true, unchanged: true });
	} finally {
		undo();
	}
});
