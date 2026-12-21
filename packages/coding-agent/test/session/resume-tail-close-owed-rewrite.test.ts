/**
 * A session read from its newest compaction's cut on that owes a rewrite when it closes: a header change, or an
 * in-place edit, whose rewrite could not read the entries before the cut. The close writes the wanted state whole, so
 * it reads those entries first, and that read counts once in `SessionManager.historyFallbacks` under
 * `CLOSE_OWED_REWRITE_READ`.
 */
import { afterEach, beforeEach, expect, it, spyOn, vi } from "bun:test";
import { CLOSE_OWED_REWRITE_READ, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	deterministic,
	generateEveryKindSession,
	openFullReference,
	pathSince,
	REOPEN_IDS,
	shapeOf,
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
