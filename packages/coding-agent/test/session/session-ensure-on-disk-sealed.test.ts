/**
 * On a file store, a seal for the close that comes before the rewrite `ensureOnDisk()` queued drops that rewrite:
 * after the seal only the close writes the entries. So `ensureOnDisk()` resolves or rejects as that close leaves them.
 * When the close stores the entry, `ensureOnDisk()` resolves once the file holds it; when the store refuses the
 * close's write too, it rejects with the close's failure, and the file lacks the entry.
 */
import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

const MARK = "the entry whose append the store refused";
const REFUSAL = "The store refuses every write of the session";

for (const close of ["stored", "refused"] as const) {
	it(`ensureOnDisk reports the close after a seal that dropped its rewrite (close ${close})`, async () => {
		using dir = TempDir.createSync("@omp-ensure-sealed-");
		await using scope = new AsyncDisposableStack();
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage, { suppressBreadcrumb: true });
		scope.defer(async () => {
			await manager.close().catch(() => undefined);
		});
		manager.appendMessage({ role: "user", content: "the first turn", timestamp: 1 });
		await manager.ensureOnDisk();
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

		// The store refuses the entry's append; a flush reports it, so the failure stands before ensureOnDisk.
		manager.appendMessage({ role: "user", content: MARK, timestamp: 2 });
		await manager.flush().catch(() => undefined);
		// The setup holds only if the append was refused: else the entry is stored before the race begins.
		const refusedFirst = !fs.readFileSync(file, "utf8").includes(MARK);
		const ensuring = manager.ensureOnDisk();
		let storedWhenEnsured: boolean | undefined;
		const ensured = ensuring.then(
			() => {
				// Read at once: a write the close makes later must not count for this call.
				storedWhenEnsured = fs.readFileSync(file, "utf8").includes(MARK);
				return "resolved";
			},
			(error: Error) => error.message,
		);
		// As a dispose does, before the rewrite ensureOnDisk queued runs: seal for the close, then close.
		manager.seal();
		if (close === "stored") refusing = false;
		const closed = manager.close().then(
			() => "resolved",
			(error: Error) => error.message,
		);
		const [ensuredState, closedState] = await Promise.all([ensured, closed]);
		const settled = (state: string) => (state === "resolved" ? state : "rejected");
		// If `ensured` is "resolved" with `storedWhenEnsured` false, ensureOnDisk returned before any write stored the
		// entry.
		expect({
			refusedFirst,
			ensured: settled(ensuredState),
			closed: settled(closedState),
			sameOutcome: ensuredState === closedState,
			storedWhenEnsured,
			stored: fs.readFileSync(file, "utf8").includes(MARK),
		}).toEqual(
			close === "stored"
				? {
						refusedFirst: true,
						ensured: "resolved",
						closed: "resolved",
						sameOutcome: true,
						storedWhenEnsured: true,
						stored: true,
					}
				: {
						refusedFirst: true,
						ensured: "rejected",
						closed: "rejected",
						sameOutcome: true,
						storedWhenEnsured: undefined,
						stored: false,
					},
		);
	});
}
