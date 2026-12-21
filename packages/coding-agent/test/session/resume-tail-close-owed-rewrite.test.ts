/**
 * A session read from its newest compaction's cut on that owes a rewrite when it closes: a header change whose
 * rewrite could not read the entries before the cut. The close writes the wanted state whole, so it reads those
 * entries first, and that read counts once in `SessionManager.historyFallbacks` under `CLOSE_OWED_REWRITE_READ`.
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
		const readChunks = storage.readChunks.bind(storage);
		let failNextRead = true;
		spyOn(storage, "readChunks").mockImplementation(((...args: Parameters<typeof readChunks>) => {
			if (failNextRead) {
				failNextRead = false;
				throw new Error("EIO: i/o error, read");
			}
			return readChunks(...args);
		}) as typeof readChunks);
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
