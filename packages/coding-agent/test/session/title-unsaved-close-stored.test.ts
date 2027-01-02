/**
 * A title set while an entry of the session is not in storage (its append failed) stores nothing at once: the
 * rename waits for the entries before it, as no title may reach storage ahead of its record. When no entry follows
 * the title, no later write carries it either, so the close is the one write left to store it: it appends the
 * missing entries, the title's record among them, then stores the title. A fresh opener of the journal then reads
 * the new title, and the missed turn and the title's record follow the entries before them. The same holds for a
 * close after a seal, as an AgentSession's close seals the manager first: also when the seal comes while flush()
 * stores the title and the store refuses that slot write, when the store refuses the slot write close makes, and when
 * the manager's state was restored from a snapshot taken while the title was owed. A title set while every entry is
 * stored is the control. Each case runs on file storage, and on SQL storage that claims sessions (SQLite always,
 * PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database).
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	type SessionStorage,
	type SessionStorageWriter,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, openLeaseDb, STILL, userTurn } from "./sql-session-lease-fixture";

const TITLE = "SYNTHETIC_TITLE_SET_WHILE_UNSAVED_Q4P7";
/** What an append fails with while the case makes appends fail. */
const APPEND_ERROR = "ENOSPC: no space left on device, write";
/** What the slot write the store refuses fails with. */
const SLOT_ERROR = "EIO: synthetic title slot refusal";
/**
 * The control (every entry stored when the title is set), then the title set while the turn is missing. `step` is what
 * happens between the rename and close(): nothing, a seal, a seal while flush() stores the title and the store refuses
 * that slot write, a seal with the store refusing every slot write, or a restore from a snapshot, flush() and a seal.
 */
const CASES = [
	{ name: "is stored by close() when every entry is stored (control)", missed: false, step: "none" },
	{ name: "is stored by close() with no later write, and a fresh opener reads it", missed: true, step: "none" },
	{ name: "is stored by a close() after seal(), and a fresh opener reads it", missed: true, step: "seal" },
	{
		name: "is stored by a close() after a seal() that came while flush() stored it and the store refused the slot",
		missed: true,
		step: "sealDuringRefusedFlush",
	},
	{
		name: "is stored by a close() after seal() while the store refuses the title slot write",
		missed: true,
		step: "sealRefusingSlot",
	},
	{
		name: "is stored by a close() after the state was restored from a snapshot taken while it was owed",
		missed: true,
		step: "restore",
	},
] as const;

/** Make the next title slot write of `storage` wait for `resume`, then fail; `attempted` settles when it starts. */
function refuseNextSlotWrite(storage: SessionStorage, resume: Promise<void>, attempted: () => void): void {
	const update = storage.updateSessionTitle.bind(storage);
	storage.updateSessionTitle = async () => {
		storage.updateSessionTitle = update;
		attempted();
		await resume;
		throw Object.assign(new Error(SLOT_ERROR), { code: "EIO" });
	};
}

function assistantMessage(text: string) {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected the bundled anthropic model");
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

/**
 * Make every append through a writer `storage` opens fail while `failing()` holds, before the writer takes the line,
 * as a full disk or a dropped connection fails a turn's write. Everything else goes to the writer.
 */
function failAppendsWhile(storage: SessionStorage, failing: () => boolean): void {
	const openWriter = storage.openWriter.bind(storage);
	storage.openWriter = (file, options) => {
		const writer = openWriter(file, options);
		const refuse = (): void => {
			if (failing()) throw Object.assign(new Error(APPEND_ERROR), { code: "ENOSPC" });
		};
		const appendSync = writer.appendSync?.bind(writer);
		const flushSync = writer.flushSync?.bind(writer);
		const wrapped: SessionStorageWriter = {
			append: async line => {
				refuse();
				await writer.append(line);
			},
			flush: () => writer.flush(),
			isOpen: () => writer.isOpen(),
			close: () => writer.close(),
			getError: () => writer.getError(),
		};
		if (appendSync) {
			wrapped.appendSync = line => {
				refuse();
				appendSync(line);
			};
		}
		if (flushSync) wrapped.flushSync = flushSync;
		return wrapped;
	};
}

for (const { adapter, url } of [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS]) {
	describe.skipIf(!url)(`a title set while an entry is not in storage, on ${adapter} storage`, () => {
		for (const { name, missed, step } of CASES) {
			it(
				name,
				async () => {
					using dir = TempDir.createSync("@omp-title-unsaved-close-");
					await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url ?? "");
					const storage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
					let failing = false;
					failAppendsWhile(storage, () => failing);
					const sessionDir = db ? path.join(db.dir.path(), "sessions", "-project-") : dir.join("sessions");
					const manager = SessionManager.create(dir.path(), sessionDir, storage, { suppressBreadcrumb: true });
					let closed = false;
					try {
						// Each seed write lands before the next, so storage holds every entry and nothing more is owed.
						manager.appendMessage(assistantMessage("seed"));
						await manager.flush();
						manager.appendMessage(userTurn("before"));
						await manager.flush();
						const file = manager.getSessionFile() ?? "";

						// The turn's append fails, and so does the title record's: the rename finds an entry missing from
						// storage and returns without storing the title. No entry follows it. The control's turn lands.
						failing = missed;
						manager.appendMessage(userTurn("missed"));
						const appendFailed = manager.getPersistenceFailure()?.message ?? null;
						const renamed = await manager.setSessionName(TITLE, "user");
						failing = false;
						if (step === "seal") manager.seal();
						if (step === "sealDuringRefusedFlush") {
							const attempted = Promise.withResolvers<void>();
							const resume = Promise.withResolvers<void>();
							refuseNextSlotWrite(storage, resume.promise, attempted.resolve);
							const flushing = manager.flush();
							await attempted.promise;
							manager.seal();
							resume.resolve();
							await flushing;
						}
						if (step === "sealRefusingSlot") {
							storage.updateSessionTitle = async () => {
								throw Object.assign(new Error(SLOT_ERROR), { code: "EIO" });
							};
							manager.seal();
						}
						if (step === "restore") {
							manager.restoreState(manager.captureState());
							await manager.flush();
							manager.seal();
						}
						const close = await manager.close().then(
							() => "resolved",
							(error: unknown) => String(error),
						);
						closed = true;

						const reader = db ? await db.open({ claims: false }) : new FileSessionStorage();
						const opener = await SessionManager.open(file, path.dirname(file), reader, {
							suppressBreadcrumb: true,
						});
						const entries = opener.getEntries();
						const reopened = {
							title: opener.getSessionName(),
							turns: entries.flatMap(entry =>
								entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : [],
							),
							titles: entries.flatMap(entry => (entry.type === "title_change" ? [entry.title] : [])),
							last: entries.at(-1)?.type,
						};
						await opener.close();

						expect({ appendFailed, renamed, close, reopened }).toEqual({
							appendFailed: missed ? APPEND_ERROR : null,
							renamed: true,
							close: "resolved",
							reopened: { title: TITLE, turns: ["before", "missed"], titles: [TITLE], last: "title_change" },
						});
					} finally {
						if (!closed) await manager.close().catch(() => undefined);
					}
				},
				60_000,
			);
		}
	});
}

// Close stores the missing entries, the title's record among them, then writes the title slot by path. Another file
// a cooperating writer puts on that path in between (under the publish lock, as file storage replaces a session) is no
// journal of this session's: close leaves it byte for byte as it is, and the title is not lost in silence. The file
// comes before the slot write checks the path, after that check, or, with no seal, before the ordinary slot write.
const REPLACED_CASES = [
	{ when: "before the slot write checks the path, after a seal", at: "drain", seal: true },
	{ when: "after the slot write checked the path, after a seal", at: "slot", seal: true },
	{ when: "before the slot write, with no seal", at: "drain", seal: false },
] as const;
for (const { when, at, seal } of REPLACED_CASES) {
	it(`leaves a file put on the journal's path ${when} as it is, on file storage`, async () => {
		using dir = TempDir.createSync("@omp-title-unsaved-replaced-");
		const storage = new FileSessionStorage();
		let failing = false;
		failAppendsWhile(storage, () => failing);
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage, { suppressBreadcrumb: true });
		const otherStorage = new FileSessionStorage();
		const other = SessionManager.create(dir.path(), dir.join("other"), otherStorage, { suppressBreadcrumb: true });
		other.appendMessage(assistantMessage("replacement"));
		await other.flush();
		await other.setSessionName("SYNTHETIC_REPLACEMENT_TITLE", "user");
		const otherFile = other.getSessionFile() ?? "";
		await other.close();
		const replacement = fs.readFileSync(otherFile, "utf8");
		let closed = false;
		try {
			manager.appendMessage(assistantMessage("seed"));
			await manager.flush();
			const file = manager.getSessionFile() ?? "";
			failing = true;
			manager.appendMessage(userTurn("missed"));
			const appendFailed = manager.getPersistenceFailure()?.message ?? null;
			const renamed = await manager.setSessionName(TITLE, "user");
			failing = false;
			let replaced = false;
			const replace = (): void => {
				if (replaced || !fs.readFileSync(file, "utf8").includes(TITLE)) return;
				replaced = otherStorage.replaceSessionFileSync(file, otherFile, () => true);
			};
			if (at === "drain") {
				const drain = storage.drain.bind(storage);
				storage.drain = async (...args) => {
					await drain(...args);
					replace();
				};
			} else {
				const update = storage.updateSessionTitle.bind(storage);
				storage.updateSessionTitle = async (...args) => {
					replace();
					await update(...args);
				};
			}
			if (seal) manager.seal();
			const close = await manager.close().then(
				() => "resolved",
				(error: unknown) => String(error),
			);
			closed = true;
			// Not lost in silence: close rejects, or the session went on in another file, which holds the title.
			const moved = manager.getSessionFile();
			let movedTitle: string | undefined;
			if (close === "resolved" && moved && moved !== file) {
				const opener = await SessionManager.open(moved, path.dirname(moved), new FileSessionStorage(), {
					suppressBreadcrumb: true,
				});
				movedTitle = opener.getSessionName();
				await opener.close();
			}
			console.log(`replaced ${at} seal=${seal}: close=${close} moved=${moved !== file} title=${movedTitle}`);

			expect({
				appendFailed,
				renamed,
				replaced,
				untouched: fs.readFileSync(file, "utf8") === replacement,
				titleKept: close === "resolved" ? movedTitle === TITLE : close.includes("Error"),
			}).toEqual({ appendFailed: APPEND_ERROR, renamed: true, replaced: true, untouched: true, titleKept: true });
		} finally {
			if (!closed) await manager.close().catch(() => undefined);
		}
	}, 60_000);
}

/** Run `run` once `ticks` more microtasks have run: each tick queues the next behind the microtasks queued before it. */
function afterTicks(ticks: number, run: () => void): void {
	if (ticks === 0) run();
	else queueMicrotask(() => afterTicks(ticks - 1, run));
}

/** The most microtasks a case waits before its append; the sweep ends sooner once flush() rejects three times running. */
const MAX_TICKS = 120;

// A flush() with the title owed: its heal's append of the missing entries is refused once more, so its own attempt to
// store the title finds an entry missing and stores nothing. Then an append of the caller's retries the whole missing
// tail, the title's record among it, on a store that confirms appends later (SQLite here), and that append can land
// in the flush's last wait, which waits until the store confirms the entries it was called for. A flush that then
// returns must have stored the title: a fresh reader takes the title from the stored slot, and no later write may
// come to store it. Which microtask the append lands on is swept, from the end of the heal's drain on, so the sweep
// also reaches the one between the flush's attempt and its last wait. A flush whose append lands after that wait
// rejects with the append's failure, as it should: the sweep must reach such a case, or it did not pass the wait.
it("a flush() that returns after an append stored the missing entries in its last wait has stored the title, on sqlite storage", async () => {
	const outcomes: { ticks: number; flush: string; owed: boolean; storedTitle: string | null }[] = [];
	let rejectedRunning = 0;
	for (let ticks = 0; ticks <= MAX_TICKS && rejectedRunning < 3; ticks++) {
		using dir = TempDir.createSync("@omp-title-unsaved-last-wait-");
		await using db = await openLeaseDb("sqlite", "sqlite");
		const storage = await db.open({ lease: STILL });
		let failing = false;
		let refuseOnce = false;
		let armed = false;
		failAppendsWhile(storage, () => {
			if (failing) return true;
			if (!refuseOnce) return false;
			refuseOnce = false;
			armed = true;
			return true;
		});
		const sessionDir = path.join(db.dir.path(), "sessions", "-project-");
		const manager = SessionManager.create(dir.path(), sessionDir, storage, { suppressBreadcrumb: true });
		let appended: Promise<void> = Promise.resolve();
		// The first drain that ends after the refused heal append is the heal's own: the append is timed from its end.
		const fire = (): void => {
			if (!armed) return;
			armed = false;
			const done = Promise.withResolvers<void>();
			appended = done.promise;
			afterTicks(ticks, () => {
				manager.appendMessage(userTurn("after"));
				done.resolve();
			});
		};
		const drain = storage.drain.bind(storage);
		storage.drain = async (...args) => {
			await drain(...args);
			fire();
		};
		const drainQueued = storage.drainQueued.bind(storage);
		storage.drainQueued = async (...args) => {
			await drainQueued(...args);
			fire();
		};
		try {
			manager.appendMessage(assistantMessage("seed"));
			await manager.flush();
			const file = manager.getSessionFile() ?? "";
			// The turn's append fails, and so does the title record's: the title is owed.
			failing = true;
			manager.appendMessage(userTurn("missed"));
			await manager.setSessionName(TITLE, "user");
			failing = false;
			refuseOnce = true;
			const flush = await manager.flush().then(
				() => "resolved",
				(error: unknown) => String(error),
			);
			const owed = manager.captureState().titleOwed;
			const storedTitle = (await db.row(file))?.title ?? null;
			await appended;
			outcomes.push({ ticks, flush, owed, storedTitle });
			rejectedRunning = flush === "resolved" ? 0 : rejectedRunning + 1;
		} finally {
			await manager.close().catch(() => undefined);
		}
	}
	console.log(
		outcomes
			.map(
				o => `${o.ticks}:${o.flush === "resolved" ? "resolved" : "rejected"}:owed=${o.owed}:slot=${o.storedTitle}`,
			)
			.join(" "),
	);
	const resolved = outcomes.filter(outcome => outcome.flush === "resolved");
	expect({
		// Control: the sweep has cases before and after the last wait, so the cases between them were run.
		crossedLastWait: resolved.length > 0 && outcomes.at(-1)?.flush !== "resolved",
		titleOwedAfterResolvedFlush: resolved
			.filter(outcome => outcome.owed || outcome.storedTitle !== TITLE)
			.map(outcome => outcome.ticks),
	}).toEqual({ crossedLastWait: true, titleOwedAfterResolvedFlush: [] });
}, 600_000);
