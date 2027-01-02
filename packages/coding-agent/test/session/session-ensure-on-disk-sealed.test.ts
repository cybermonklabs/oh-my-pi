/**
 * On a file store, a seal for the close that comes before the rewrite `ensureOnDisk()` queued drops that rewrite:
 * after the seal only the close writes the entries. So `ensureOnDisk()` resolves or rejects as that close leaves them.
 * When the close stores the entry, `ensureOnDisk()` resolves once the file holds it; when the store refuses the
 * close's write too, it rejects with the close's failure, and the file lacks the entry.
 *
 * The rewrite the seal drops is one after a refused append to a stored file (`stored`), or the first write of a file
 * that was never stored (`cancelled`), which no append can follow: the close then writes the whole file. The close
 * starts after the seal, as a dispose does, or just before it, when a close already runs.
 */
import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

const MARK = "the entry whose append the store refused";
const REFUSAL = "The store refuses every write of the session";

const CASES = [
	{ first: "stored", order: "seal, close" },
	{ first: "cancelled", order: "seal, close" },
	{ first: "stored", order: "close, seal" },
	{ first: "cancelled", order: "close, seal" },
] as const;

/** What `file` holds of the entry: "absent" with no file, else whether it holds the entry. */
function holds(file: string): "absent" | "stored" | "lacks" {
	if (!fs.existsSync(file)) return "absent";
	return fs.readFileSync(file, "utf8").includes(MARK) ? "stored" : "lacks";
}

for (const { first, order } of CASES) {
	for (const close of ["stored", "refused"] as const) {
		const dropped = first === "stored" ? "its rewrite" : "the file's first write";
		const started = order === "close, seal" ? ", a close started before the seal" : "";
		it(`ensureOnDisk reports the close after a seal that dropped ${dropped}${started} (close ${close})`, async () => {
			using dir = TempDir.createSync("@omp-ensure-sealed-");
			await using scope = new AsyncDisposableStack();
			const storage = new FileSessionStorage();
			const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage, { suppressBreadcrumb: true });
			scope.defer(async () => {
				await manager.close().catch(() => undefined);
			});
			manager.appendMessage({ role: "user", content: "the first turn", timestamp: 1 });
			if (first === "stored") await manager.ensureOnDisk();
			const file = manager.getSessionFile() ?? "";

			let refusing = true;
			const refuse = () => {
				if (refusing) throw new Error(REFUSAL);
			};
			const openWriter = storage.openWriter.bind(storage);
			const writeLinesSync = storage.writeLinesSync.bind(storage);
			const writeTextSync = storage.writeTextSync.bind(storage);
			const writeLinesAtomic = storage.writeLinesAtomic.bind(storage);
			const writeTextAtomic = storage.writeTextAtomic.bind(storage);
			const spies = [
				spyOn(storage, "openWriter").mockImplementation((target, options) => {
					refuse();
					return openWriter(target, options);
				}),
				spyOn(storage, "writeLinesSync").mockImplementation((target, lines, options) => {
					refuse();
					writeLinesSync(target, lines, options);
				}),
				spyOn(storage, "writeTextSync").mockImplementation((target, content, options) => {
					refuse();
					writeTextSync(target, content, options);
				}),
				spyOn(storage, "writeLinesAtomic").mockImplementation(async (target, lines, options) => {
					refuse();
					await writeLinesAtomic(target, lines, options);
				}),
				spyOn(storage, "writeTextAtomic").mockImplementation(async (target, content, options) => {
					refuse();
					await writeTextAtomic(target, content, options);
				}),
			];
			scope.defer(() => {
				for (const spy of spies) spy.mockRestore();
			});

			manager.appendMessage({ role: "user", content: MARK, timestamp: 2 });
			// On a stored file the store refuses the entry's append; a flush reports it, so the failure stands before
			// ensureOnDisk. The setup holds only if the append was refused: else the entry is stored before the race
			// begins. A file never stored stays absent until ensureOnDisk's first write.
			if (first === "stored") await manager.flush().catch(() => undefined);
			const before = holds(file);
			const ensuring = manager.ensureOnDisk();
			let storedWhenEnsured: string | undefined;
			let ensuredState = "pending";
			const ensured = ensuring.then(
				() => {
					// Read at once: a write the close makes later must not count for this call.
					storedWhenEnsured = holds(file);
					ensuredState = "resolved";
				},
				(error: Error) => {
					ensuredState = error.message;
				},
			);
			// As a dispose does, before the rewrite ensureOnDisk queued runs: seal for the close, then close; or start the
			// close, then seal.
			let closing: Promise<void> | undefined;
			if (order === "close, seal") {
				if (close === "stored") refusing = false;
				closing = manager.close();
			}
			manager.seal();
			if (close === "stored") refusing = false;
			closing ??= manager.close();
			const closedState = await closing.then(
				() => "resolved",
				(error: Error) => error.message,
			);
			// Once the close has ended ensureOnDisk settles; one still pending here waits for a close that never comes.
			const deadline = Date.now() + 5_000;
			while (ensuredState === "pending" && Date.now() < deadline) await Bun.sleep(10);
			if (ensuredState !== "pending") await ensured;
			const settled = (state: string) => (state === "resolved" || state === "pending" ? state : "rejected");
			// If `ensured` is "resolved" with `storedWhenEnsured` other than "stored", ensureOnDisk returned before any
			// write stored the entry.
			expect({
				before,
				ensured: settled(ensuredState),
				closed: settled(closedState),
				sameOutcome: ensuredState === closedState,
				storedWhenEnsured,
				stored: holds(file),
			}).toEqual({
				before: first === "stored" ? "lacks" : "absent",
				ensured: close === "stored" ? "resolved" : "rejected",
				closed: close === "stored" ? "resolved" : "rejected",
				sameOutcome: true,
				storedWhenEnsured: close === "stored" ? "stored" : undefined,
				stored: close === "stored" ? "stored" : first === "stored" ? "lacks" : "absent",
			});
		});
	}
}
