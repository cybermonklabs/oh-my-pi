import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { isRecord, logger, sanitizeText, TempDir } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import { disposeSessionQuietly } from "../../src/main";
import { formatPersistenceDurabilityFailure, formatPersistenceFailure } from "../../src/modes/persistence-failure";
import { runPrintMode } from "../../src/modes/print-mode";
import { registerRpcPersistenceSurface } from "../../src/modes/rpc/rpc-mode";
import type { AgentSession } from "../../src/session/agent-session";
import { IndexedSessionStorage } from "../../src/session/indexed-session-storage";
import {
	type AtomicEntryBatchState,
	SessionManager,
	SessionPersistenceIndeterminateError,
} from "../../src/session/session-manager";
import {
	FileSessionStorage,
	MemorySessionStorage,
	type SessionStorage,
	SessionWriteConflictError,
	SessionWriteOutcomeUnknownError,
} from "../../src/session/session-storage";
import { markFailedWrite } from "../../src/session/session-storage-errors";
import { TRUNCATE_LENGTHS } from "../../src/utils/render-utils";
import { truncateToWidth } from "../../src/utils/text-width";
import { MemoryBackend } from "../helpers/memory-session-backend";
import { openLeaseDb, STILL } from "../session/sql-session-lease-fixture";

const error = "ENOSPC: no space left on device";
const prefix = "Session persistence failed: ";
const assistant = { role: "assistant", content: [], stopReason: "stop", timestamp: 1 } as unknown as AssistantMessage;
const cleanup: Array<() => unknown> = [];

afterEach(async () => {
	for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

function tempDir() {
	const dir = TempDir.createSync("pi-persistence-surface-");
	cleanup.push(() => dir.remove());
	return dir.path();
}

async function store() {
	const dir = tempDir();
	const manager = SessionManager.create(dir, path.join(dir, "sessions"));
	await manager.ensureOnDisk();
	manager.appendMessage({ ...assistant, content: [{ type: "text", text: "seed" }] });
	return manager;
}

function append(manager: SessionManager, content = "failed user message") {
	manager.appendMessage({ role: "user", content, timestamp: 2 });
}

function failWrites() {
	const failure = spyOn(fs, "writeSync").mockImplementation(() => {
		throw Object.assign(new Error(error), { code: "ENOSPC" });
	});
	cleanup.push(() => failure.mockRestore());
	return failure;
}

function captureStderr(broken = false) {
	const chunks: string[] = [];
	const spy = spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
		const text = String(chunk);
		if (!broken || text.includes("Session persistence")) chunks.push(text);
		if (broken && text.includes("Session persistence"))
			throw Object.assign(new Error("broken pipe"), { code: "EPIPE" });
		return true;
	});
	cleanup.push(() => spy.mockRestore());
	return {
		text: () => chunks.join(""),
		diagnostics: () =>
			chunks
				.join("")
				.split("\n")
				.filter(line => line.includes(prefix)),
		attempted: chunks,
	};
}

function session(manager: SessionManager, overrides: Partial<AgentSession> = {}): AgentSession {
	return {
		subscribe: () => {},
		settings: Settings.isolated(),
		sessionManager: manager,
		getLastAssistantMessage: () => assistant,
		disableStopTimeTodoReminders: () => {},
		waitForRunEnd: async () => {},
		prepareForHeadlessAdvisorDrain: () => {},
		waitForIdle: async () => {},
		setTextOutput: () => {},
		waitForAdvisorCatchup: async () => true,
		prompt: async () => {
			append(manager);
		},
		dispose: once(() => manager.close()),
		...overrides,
	} as unknown as AgentSession;
}

// AgentSession.dispose() memoizes even a rejected close.
function once(close: () => Promise<void>) {
	let call: Promise<void> | undefined;
	return () => (call ??= close());
}

const prompt = { mode: "text", initialMessage: "hello" } as const;

describe("headless persistence failure (#11493)", () => {
	it.each(["live", "latched", "broken stderr"] as const)("fails print mode with %s write failure", async condition => {
		const manager = await store();
		const failure = failWrites();
		if (condition === "latched") append(manager);
		const broken = condition === "broken stderr";
		const stderr = captureStderr(broken);
		const code = await runPrintMode(session(manager), condition === "latched" ? { mode: "text" } : prompt);

		expect(code).toBe(1);
		expect(stderr.diagnostics()).toHaveLength(1);
		expect(stderr.diagnostics()[0]).toContain("ENOSPC");
		expect(stderr.text()).not.toContain("\x1b");
		if (broken) expect(stderr.attempted).toHaveLength(2);
		failure.mockRestore();
		// A later flush can append the failed entry once storage accepts writes again.
		expect(() => manager.flushSync()).not.toThrow();
		const stored = fs.readFileSync(manager.getSessionFile() as string, "utf8");
		expect(stored.split("failed user message").length - 1).toBe(1);
	});

	it("reports a recovered write failure as retryable and persists both messages", async () => {
		const manager = await store();
		const failedWrite = failWrites();
		const stderr = captureStderr();
		const code = await runPrintMode(
			session(manager, {
				prompt: async () => {
					append(manager, "before retry");
					failedWrite.mockRestore();
					append(manager, "after retry");
					return true;
				},
			}),
			prompt,
		);

		expect(code).toBe(0);
		expect(stderr.diagnostics()).toHaveLength(1);
		expect(stderr.diagnostics()[0]).toContain("Writes are retried");
		expect(stderr.text()).not.toContain("not durable");
		const transcript = await Bun.file(manager.getSessionFile()!).text();
		expect(transcript).toContain("before retry");
		expect(transcript).toContain("after retry");
	});

	it("prints a session move as a home-relative warning without failing the run", async () => {
		const dir = tempDir();
		const creator = SessionManager.create(dir, dir);
		await creator.ensureOnDisk();
		const original = creator.getSessionFile()!;
		const originalId = creator.getSessionId();
		await creator.close();

		// Simulate another live process still owning this session.
		const storage = new FileSessionStorage();
		const claim = storage.claimSession.bind(storage);
		const claimed = spyOn(storage, "claimSession").mockImplementation((id, file) =>
			id === originalId ? null : claim(id, file),
		);
		const home = spyOn(os, "homedir").mockReturnValue(dir);
		cleanup.push(
			() => claimed.mockRestore(),
			() => home.mockRestore(),
		);
		const manager = await SessionManager.open(original, dir, storage, { suppressBreadcrumb: true });
		const stderr = captureStderr();
		expect(await runPrintMode(session(manager), prompt)).toBe(0);

		const moved = manager.getSessionFile()!;
		expect(moved).not.toBe(original);
		const warning = stderr
			.text()
			.split("\n")
			.find(line => line.startsWith("Warning: "));
		expect(warning).toContain(`~/${path.basename(original)}`);
		expect(warning).toContain(`~/${path.basename(moved)}`);
		expect(warning).not.toContain(dir);
		expect(stderr.diagnostics()).toEqual([]);
	});

	it("does not misattribute a later unrelated dispose error", async () => {
		const manager = await store();
		const failedWrite = failWrites();
		captureStderr();
		const unrelated = new Error("unrelated dispose failure");
		await expect(
			runPrintMode(
				session(manager, {
					prompt: async () => {
						append(manager);
						failedWrite.mockRestore();
						append(manager);
						return true;
					},
					dispose: async () => {
						await manager.close();
						throw unrelated;
					},
				}),
				prompt,
			),
		).rejects.toBe(unrelated);
	});

	it.each(["live", "latched"])(
		"sends a %s write failure as an RPC notice without a session listener",
		async timing => {
			const manager = await store();
			failWrites();
			if (timing === "latched") append(manager);
			const frames: unknown[] = [];
			const stderr = captureStderr();
			registerRpcPersistenceSurface({ sessionManager: manager }, frame => {
				frames.push(frame);
			});
			if (timing === "live") append(manager);

			expect(frames).toEqual([
				expect.objectContaining({
					type: "notice",
					level: "error",
					source: "session-persistence",
					message: expect.stringMatching(/^Session persistence failed: [^\n]*ENOSPC[^\n]*$/),
				}),
			]);
			expect(stderr.text()).toContain("ENOSPC");
		},
	);

	it("collapses tabs, newlines, and ANSI in a persistence diagnostic", () => {
		const formatted = formatPersistenceFailure("ENOSPC:\tdisk full\n\x1b[31mretry later\x1b[0m");
		expect(formatted).toStartWith(`${prefix}ENOSPC:`);
		expect(formatted).not.toMatch(/[\t\n\x1b]/);
	});

	it("settles a cached dispose rejection without rethrowing into the fatal handler", async () => {
		const dispose = once(async () => {
			throw Object.assign(new Error(error), { code: "ENOSPC" });
		});
		const session = { dispose } as AgentSession;
		await expect(session.dispose()).rejects.toThrow("ENOSPC");
		await expect(disposeSessionQuietly(session)).resolves.toBeUndefined();
	});
});

// A session path as long as a real one: the session directory names the working directory. The notice cuts the
// store's message at 110 columns, and a path this long fills that line.
const TYPICAL_SESSION_PATH =
	"/home/user/.omp/agent/sessions/--home-user-src-project--/2026-12-28T12-00-00-000Z_0194d6a2-7c1e-7d3a-9f00-1234567890ab.jsonl";

// The words a failed batch's notice starts with, and the words that say what became of it: each before the store's
// message, which alone is cut to one line.
const BATCH_NOT_KEPT = "Session persistence failed: a batch of session entries was not kept.";
const REMOVED_FROM_MEMORY = "It was removed from memory, and no write retries it.";
const REPAIR_FAILED = "Authoritative repair failed: the session store may not match memory.";
const NO_REPAIR =
	"No repair was attempted: its write may have reached the session store, and the next write removes it from there.";
const OUTCOME_UNKNOWN =
	"The outcome of its write is unknown: it may or may not have reached the session store, and the next write removes it from there.";
const RETRY_TEXT = "Writes are retried; unsaved entries stay in memory until the store accepts them again.";

type BatchRecord = Pick<AtomicEntryBatchState, "rolledBack" | "outcomeUnknown"> | undefined;

function makeSessionManager(): SessionManager {
	const dir = tempDir();
	return SessionManager.create(dir, path.join(dir, "sessions"));
}

function assistantText(text: string): AssistantMessage {
	return { ...assistant, content: [{ type: "text", text }] };
}

function frameMessage(frame: object): string {
	return String(isRecord(frame) ? frame.message : frame);
}

function messageOf(failure: unknown): string {
	return failure instanceof Error ? failure.message : String(failure);
}

function indeterminate(failure: unknown): SessionPersistenceIndeterminateError {
	if (failure instanceof SessionPersistenceIndeterminateError) return failure;
	throw new Error(`expected SessionPersistenceIndeterminateError, got ${messageOf(failure)}`);
}

/** `manager`'s session on disk with one entry. */
async function seed(manager: SessionManager): Promise<SessionManager> {
	await manager.ensureOnDisk();
	manager.appendMessage(assistantText("seed"));
	await manager.flush();
	return manager;
}

/**
 * Run an atomic batch on `manager` while `fail` makes its store's writes fail, and give the RPC notice frames: the
 * ones a surface wired before the batch got, and the one a surface wired after it got (the failure flush() and close()
 * report, when one is latched).
 */
async function failedBatchNotices(
	manager: SessionManager,
	fail: (storage: SessionStorage) => { mockRestore(): void },
): Promise<{ failure: unknown; live: string[]; late: string[] }> {
	const live: string[] = [];
	const late: string[] = [];
	captureStderr();
	const writes = fail(manager.getStorage());
	let failure: unknown;
	try {
		registerRpcPersistenceSurface({ sessionManager: manager }, frame => live.push(frameMessage(frame)));
		failure = await manager
			.appendEntriesAtomically(() => manager.appendCustomEntry("failed-batch", {}))
			.catch((error: unknown) => error);
		registerRpcPersistenceSurface({ sessionManager: manager }, frame => late.push(frameMessage(frame)));
	} finally {
		writes.mockRestore();
	}
	return { failure, live, late };
}

/**
 * The RPC notice frames a persistence surface wired on `manager` now sends, and the batch records its observers get
 * beside each failure.
 */
function observeNotices(manager: SessionManager): { notices: string[]; records: BatchRecord[] } {
	const notices: string[] = [];
	const records: BatchRecord[] = [];
	// The surface mirrors each frame on stderr: the caller captures it (see captureStderr), once per test.
	registerRpcPersistenceSurface({ sessionManager: manager }, frame => notices.push(frameMessage(frame)));
	manager.onPersistenceError((_error, batch) => {
		records.push(batch ? { rolledBack: batch.rolledBack, outcomeUnknown: batch.outcomeUnknown } : undefined);
	});
	return { notices, records };
}

/** A session on disk with one entry, and the notices its persistence surface sends (see {@link observeNotices}). */
async function seededNotices(
	manager: SessionManager = makeSessionManager(),
): Promise<{ manager: SessionManager; notices: string[]; records: BatchRecord[] }> {
	await seed(manager);
	captureStderr();
	return { manager, ...observeNotices(manager) };
}

/** The RPC notice frames a surface wired now gets: the failure flush() and close() report, when one is latched. */
function lateNotices(manager: SessionManager): string[] {
	const late: string[] = [];
	registerRpcPersistenceSurface({ sessionManager: manager }, frame => late.push(frameMessage(frame)))();
	return late;
}

/**
 * Refuse the first whole-file write of `manager`'s store whose body holds `failMarker`, with `refusal`, before it
 * writes anything. A body that holds `holdMarker` and not `failMarker` waits for `gate` first.
 */
function refuseMarkedWrite(
	manager: SessionManager,
	options: { failMarker: string; refusal: Error; holdMarker?: string; gate?: Promise<void> },
): { calls: string[]; refused: () => number; reachedHold: Promise<void>; restore: () => void } {
	const storage = manager.getStorage();
	const publish = storage.writeLinesAtomic?.bind(storage);
	if (!publish) throw new Error("UNKNOWN: the store has no writeLinesAtomic");
	const calls: string[] = [];
	let refused = 0;
	const reachedHold = Promise.withResolvers<void>();
	const spy = spyOn(storage, "writeLinesAtomic").mockImplementation(async (file, lines, writeOptions) => {
		const body = Array.from(lines);
		const text = body.join("");
		const failing = text.includes(options.failMarker);
		const holding = options.holdMarker !== undefined && text.includes(options.holdMarker) && !failing;
		calls.push(failing ? "fail-marker" : holding ? "hold-marker" : "other");
		if (failing && refused === 0) {
			refused++;
			throw options.refusal;
		}
		if (holding) {
			reachedHold.resolve();
			await options.gate;
		}
		return publish(file, body, writeOptions);
	});
	return { calls, refused: () => refused, reachedHold: reachedHold.promise, restore: () => spy.mockRestore() };
}

function settledAs(result: PromiseSettledResult<unknown>): string {
	if (result.status === "fulfilled") return "resolved";
	return result.reason instanceof Error ? result.reason.name : String(result.reason);
}

describe("the notice of a failed atomic batch", () => {
	// If this regresses, a headless client reads that a batch whose write outcome is unknown stays in memory and is
	// retried, while the manager rolled it back out of memory and its next write removes it from the store if it landed;
	// or the cut of the store's long message drops the words that say the outcome is unknown.
	it("says a batch whose write outcome is unknown was not kept, in RPC frames", async () => {
		const manager = await seed(makeSessionManager());
		const lost = new SessionWriteOutcomeUnknownError(TYPICAL_SESSION_PATH, new Error("Connection closed"));
		const { failure, live, late } = await failedBatchNotices(manager, storage =>
			spyOn(storage, "writeLinesAtomic").mockRejectedValue(lost),
		);

		expect(failure).toBeInstanceOf(SessionPersistenceIndeterminateError);
		// Live observers hear the batch after its rollback, with the failure it ends with; a late surface gets the same
		// failure, the one flush() and close() report. Both notices name the store's error.
		expect(late).toEqual(live);
		expect(live).toHaveLength(1);
		const printed = live[0] ?? "";
		expect(printed).toStartWith(
			`${BATCH_NOT_KEPT} ${OUTCOME_UNKNOWN} The outcome of a write to the session store is unknown`,
		);
		// Only the store's message is cut, after the words that say what happened.
		expect(printed).toEndWith("…");
		expect(printed).not.toContain("Writes are retried");
		expect(printed).not.toContain("in memory");
		expect(printed).not.toContain("repair");
		await manager.recoverPersistenceFromCurrentState();
	});

	// If this regresses, a write outside a batch whose outcome is unknown loses its retry text, whose entries do stay
	// in memory, or the notice's cut of the store's message drops the words that say the outcome is unknown.
	it("keeps the retry text for a write outside a batch whose outcome is unknown", async () => {
		const { manager, notices, records } = await seededNotices();
		const lost = new SessionWriteOutcomeUnknownError(TYPICAL_SESSION_PATH, new Error("Connection closed"));
		const write = spyOn(manager.getStorage(), "writeLinesAtomic").mockRejectedValueOnce(lost);
		try {
			await manager.rewriteEntries().catch(() => undefined);
		} finally {
			write.mockRestore();
		}
		expect(records).toEqual([undefined]);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toStartWith(
			"Session persistence failed: The outcome of a write to the session store is unknown:",
		);
		expect(notices[0]).toEndWith(RETRY_TEXT);
		await manager.recoverPersistenceFromCurrentState();
	});

	// If this regresses, a headless client reads that a batch the store refused stays in memory and is retried, while
	// the manager rolled it back out of memory and no write retries it.
	it("says a batch the store refused was not kept and is not retried, in the RPC frame", async () => {
		const manager = await seed(makeSessionManager());
		const refusal = new Error("disk unplugged");
		const { failure, live, late } = await failedBatchNotices(manager, storage =>
			spyOn(storage, "writeLinesAtomic").mockRejectedValueOnce(refusal),
		);

		expect(failure).toBe(refusal);
		// What the notice says happened: the batch is in neither memory nor the store, and the repair after it worked.
		expect(JSON.stringify(manager.getEntries())).not.toContain("failed-batch");
		expect(fs.readFileSync(manager.getSessionFile() as string, "utf8")).not.toContain("failed-batch");
		expect(manager.getPersistenceFailure()).toBeUndefined();
		expect(live).toEqual([`${BATCH_NOT_KEPT} ${REMOVED_FROM_MEMORY} disk unplugged`]);
		expect(late).toEqual([]);
	});

	// If this regresses, the cut of a long store message drops the words that say a refused batch left memory and is
	// not retried.
	it("says a batch the store refused with a long message was not kept, before the cut of that message", async () => {
		const manager = await seed(makeSessionManager());
		const refusal = new Error(`EACCES: permission denied, open '${TYPICAL_SESSION_PATH}'`);
		const { failure, live } = await failedBatchNotices(manager, storage =>
			spyOn(storage, "writeLinesAtomic").mockRejectedValueOnce(refusal),
		);

		expect(failure).toBe(refusal);
		expect(live).toHaveLength(1);
		const printed = live[0] ?? "";
		expect(printed).toStartWith(
			`${BATCH_NOT_KEPT} ${REMOVED_FROM_MEMORY} EACCES: permission denied, open '/home/user/`,
		);
		expect(printed).toEndWith("…");
	});

	// If this regresses, a batch whose repair ran and failed reads as kept in memory and retried, or as a batch no
	// repair was attempted for, or live observers never hear that the repair failed, or the cut of the store's message
	// drops the words that say the repair failed.
	it.each([
		["an ordinary", "Connection terminated unexpectedly while the session store committed the write"],
		[
			"a long",
			`Connection terminated unexpectedly while the session store committed the write to ${TYPICAL_SESSION_PATH}`,
		],
	])(
		"says a batch whose repair failed was not kept, and that the repair failed (%s store message)",
		async (_, lost) => {
			const manager = await seed(makeSessionManager());
			const { failure, live, late } = await failedBatchNotices(manager, storage => {
				const publish = storage.writeLinesAtomic?.bind(storage);
				// The batch lands but its answer is lost; the repair that follows fails before it writes anything.
				return spyOn(storage, "writeLinesAtomic")
					.mockImplementationOnce(async (file, lines, options) => {
						await publish?.(file, lines, options);
						throw new Error(lost);
					})
					.mockRejectedValueOnce(new Error("disk unplugged"));
			});

			expect(indeterminate(failure).repairAttempted).toBe(true);
			expect(messageOf(failure)).toBe(
				`Session persistence is indeterminate after "${lost}" and authoritative repair failed.`,
			);
			expect(JSON.stringify(manager.getEntries())).not.toContain("failed-batch");
			// Observers hear the batch's failure once its entries left memory: by then the repair failed, and every
			// surface, live or wired later, says so.
			const detail = truncateToWidth(lost, TRUNCATE_LENGTHS.LINE);
			expect({ live, late }).toEqual({
				live: [`${BATCH_NOT_KEPT} ${REMOVED_FROM_MEMORY} ${REPAIR_FAILED} ${detail}`],
				late: [`${BATCH_NOT_KEPT} ${REMOVED_FROM_MEMORY} ${REPAIR_FAILED} ${detail}`],
			});
			await manager.recoverPersistenceFromCurrentState();
		},
	);

	// If this regresses, an observer told that a batch was removed from memory still reads the batch's entries: the
	// notice goes out before the rollback takes them out.
	it("tells observers of a failed batch only after its entries left memory", async () => {
		const manager = await seed(makeSessionManager());
		const seen: boolean[] = [];
		manager.onPersistenceError((_, batch) => {
			if (batch?.rolledBack) seen.push(JSON.stringify(manager.getEntries()).includes("failed-batch"));
		});
		const write = spyOn(manager.getStorage(), "writeLinesAtomic").mockRejectedValueOnce(new Error("disk unplugged"));
		try {
			await manager
				.appendEntriesAtomically(() => manager.appendCustomEntry("failed-batch", {}))
				.catch(() => undefined);
		} finally {
			write.mockRestore();
		}
		if (seen.length === 0) throw new Error("UNKNOWN: no observer heard the batch's failure with its record");
		expect({ entriesInMemoryWhenTold: seen }).toEqual({ entriesInMemoryWhenTold: [false] });
		await manager.recoverPersistenceFromCurrentState();
	});

	// If this regresses, a surface wired while a failed batch's write is noted, before the rollback, is told at once
	// that the batch was removed from memory while its entries are still there: the latched failure is replayed to it.
	it("tells a surface wired before a failed batch's rollback only after its entries left memory", async () => {
		const manager = await seed(makeSessionManager());
		const seen: boolean[] = [];
		let wired = false;
		// The store's failure is logged as it is noted, before the batch's catch rolls the batch back.
		const log = spyOn(logger, "error").mockImplementation((message: string) => {
			if (wired || message !== "Session persistence error.") return;
			wired = true;
			manager.onPersistenceError((_, batch) => {
				if (batch?.rolledBack) seen.push(JSON.stringify(manager.getEntries()).includes("failed-batch"));
			});
		});
		const write = spyOn(manager.getStorage(), "writeLinesAtomic").mockRejectedValueOnce(new Error("disk unplugged"));
		try {
			await manager
				.appendEntriesAtomically(() => manager.appendCustomEntry("failed-batch", {}))
				.catch(() => undefined);
		} finally {
			write.mockRestore();
			log.mockRestore();
		}
		if (!wired || seen.length === 0) throw new Error(`UNKNOWN: wired=${wired}, told with the record ${seen.length}`);
		expect({ entriesInMemoryWhenTold: seen }).toEqual({ entriesInMemoryWhenTold: [false] });
		await manager.recoverPersistenceFromCurrentState();
	});

	// If this regresses, an append-only batch whose uncertain tail could not be read reads as a batch whose repair ran
	// and failed, while no repair ran: its failure claims a repair, and the notice says the store may not match memory;
	// or the notice drops that the batch's append may be in the store until the next write.
	it("says no repair was attempted for an append-only batch whose uncertain tail could not be read", async () => {
		const storage = new MemorySessionStorage();
		const manager = SessionManager.create("/cwd", "/sessions", storage);
		cleanup.push(() => manager.close().catch(() => undefined));
		const last = manager.appendMessage({
			...assistant,
			content: [
				{ type: "thinking", thinking: "reasoning" },
				{ type: "text", text: "answer" },
			],
		});
		await manager.ensureOnDisk();
		captureStderr();
		const { notices } = observeNotices(manager);
		const append = storage.appendSync.bind(storage);
		// The shake's append lands and reports a failure; the read of the tail it left fails.
		const appended = spyOn(storage, "appendSync").mockImplementationOnce((file, text) => {
			append(file, text);
			throw new Error("could not confirm append");
		});
		const tail = spyOn(storage, "readTextSlices").mockRejectedValueOnce(new Error("tail read failed"));
		let failure: unknown;
		// Read before the restore, which clears the spy's calls.
		let tailReads = 0;
		try {
			failure = await manager
				.appendShakeDelta({ at: Date.now(), ops: [{ kind: "thinking", entryId: last }] })
				.catch((error: unknown) => error);
		} finally {
			tailReads = tail.mock.calls.length;
			appended.mockRestore();
			tail.mockRestore();
		}
		if (tailReads === 0) throw new Error(`UNKNOWN: the tail was never read (${messageOf(failure)})`);
		expect({
			repairAttempted: indeterminate(failure).repairAttempted,
			message: messageOf(failure),
			lastNotice: notices.at(-1),
			repairFailedNotices: notices.filter(notice => notice.includes(REPAIR_FAILED)),
		}).toEqual({
			repairAttempted: false,
			message: 'Session persistence is indeterminate: no repair was attempted after "could not confirm append".',
			lastNotice: `${BATCH_NOT_KEPT} ${REMOVED_FROM_MEMORY} ${NO_REPAIR} could not confirm append`,
			repairFailedNotices: [],
		});
		await manager.recoverPersistenceFromCurrentState();
	});

	// If this regresses, a store that gives back one error object for two writes makes the failure of a later batch's
	// opening write read as a batch that was not kept, live and for a late surface, while that write's entries stay
	// in memory and the next write sends them: what the notice says comes from the batch's record, not from the error.
	it.each([
		["each write with its own error object", false],
		["both writes with one error object", true],
	])("keeps the retry text for a batch's opening write after another batch failed (%s)", async (_, shared) => {
		const failed = makeSessionManager();
		const opening = makeSessionManager();
		const cause = new Error("connection closed during COMMIT");
		const batchError = new SessionWriteOutcomeUnknownError(TYPICAL_SESSION_PATH, cause);
		const openingError = shared ? batchError : new SessionWriteOutcomeUnknownError(TYPICAL_SESSION_PATH, cause);
		captureStderr();
		const failedNotices = observeNotices(failed).notices;
		const openingNotices = observeNotices(opening).notices;
		try {
			await seed(failed);
			const failBatch = spyOn(failed.getStorage(), "writeLinesAtomic").mockRejectedValueOnce(batchError);
			let batchFailure: unknown;
			try {
				batchFailure = await failed
					.appendEntriesAtomically(() => failed.appendCustomEntry("drop-me", {}))
					.catch((error: unknown) => error);
			} finally {
				failBatch.mockRestore();
			}
			expect(batchFailure).toBeInstanceOf(SessionPersistenceIndeterminateError);
			expect(JSON.stringify(failed.getEntries())).not.toContain("drop-me");
			expect(failedNotices).toHaveLength(1);
			expect(failedNotices[0]).toStartWith(`${BATCH_NOT_KEPT} ${OUTCOME_UNKNOWN}`);
			await failed.recoverPersistenceFromCurrentState();

			// No session file exists yet, so the batch's opening writes this entry: the session's first write.
			opening.appendMessage({ role: "user", content: "persist-me-next-time", timestamp: 1 });
			const failOpening = spyOn(opening.getStorage(), "writeLinesAtomic").mockRejectedValueOnce(openingError);
			let openingFailure: unknown;
			try {
				openingFailure = await opening
					.appendEntriesAtomically(() => opening.appendCustomEntry("never-staged", {}))
					.catch((error: unknown) => error);
			} finally {
				failOpening.mockRestore();
			}
			// A surface wired after the failure hears the failure flush() and close() report.
			openingNotices.push(...lateNotices(opening));
			expect(indeterminate(openingFailure).operationError).toBe(openingError);
			expect(JSON.stringify(opening.getEntries())).toContain("persist-me-next-time");
			expect(openingNotices).toHaveLength(2);
			for (const notice of openingNotices) {
				expect(notice).toEndWith(RETRY_TEXT);
				expect(notice).not.toContain("not kept");
			}
			await opening.recoverPersistenceFromCurrentState();
			expect(fs.readFileSync(opening.getSessionFile() as string, "utf8")).toContain("persist-me-next-time");
		} finally {
			await failed.close().catch(() => undefined);
			await opening.close().catch(() => undefined);
		}
	});

	// If this regresses, the failure of a batch's opening write (the session's first write, before the batch takes any
	// entry) reads as a batch that was not kept, while the session's entries stay in memory and the next write sends
	// them, as the retry text says; or the failure flush() and close() report claims a repair that never ran.
	it("keeps the retry text when a batch's opening write has an unknown outcome, live and for a late surface", async () => {
		const manager = makeSessionManager();
		// No session file exists yet, so the batch's opening writes this entry: the session's first write.
		manager.appendMessage({ role: "user", content: "kept in memory", timestamp: 1 });
		captureStderr();
		const { notices } = observeNotices(manager);
		const lost = new SessionWriteOutcomeUnknownError(TYPICAL_SESSION_PATH, new Error("Connection closed"));
		const opening = spyOn(manager.getStorage(), "writeLinesAtomic").mockRejectedValueOnce(lost);
		let failure: unknown;
		try {
			failure = await manager
				.appendEntriesAtomically(() => manager.appendCustomEntry("never-staged", {}))
				.catch((error: unknown) => error);
			// A surface wired after the failure hears the failure flush() and close() report.
			notices.push(...lateNotices(manager));
		} finally {
			opening.mockRestore();
		}

		expect(indeterminate(failure).operationError).toBe(lost);
		expect(indeterminate(failure).repairAttempted).toBe(false);
		// What the retry text says: the batch never staged an entry, and the session's entry stays in memory.
		expect(JSON.stringify(manager.getEntries())).toContain("kept in memory");
		expect(JSON.stringify(manager.getEntries())).not.toContain("never-staged");
		expect(notices).toHaveLength(2);
		expect(notices[0]).toStartWith(
			"Session persistence failed: The outcome of a write to the session store is unknown:",
		);
		expect(notices[1]).toStartWith(
			"Session persistence failed: Session persistence is indeterminate: no repair was attempted after",
		);
		for (const notice of notices) {
			expect(notice).toEndWith(RETRY_TEXT);
			expect(notice).not.toContain("not kept");
		}
		// The next write sends the entry.
		await manager.recoverPersistenceFromCurrentState();
		expect(manager.getPersistenceFailure()).toBeUndefined();
		expect(fs.readFileSync(manager.getSessionFile() as string, "utf8")).toContain("kept in memory");
	});
});

describe("a batch's record goes with the batch's own writes alone", () => {
	// If this regresses, a full rewrite another caller starts while a batch is open takes the batch's record when it
	// fails: the batch commits, and every surface says it was not kept.
	it("keeps the retry text for a rewrite started inside an open batch that fails while the batch commits", async () => {
		const { manager, notices, records } = await seededNotices();
		const spy = refuseMarkedWrite(manager, { failMarker: "cache-key-inside", refusal: new Error("disk unplugged") });
		let rewrite: Promise<unknown> | undefined;
		let batch: PromiseSettledResult<unknown>;
		try {
			[batch] = await Promise.allSettled([
				manager.appendEntriesAtomically(() => {
					manager.appendCustomEntry("kept-inside", {});
					rewrite = manager.setTaskPromptCacheKey("cache-key-inside").catch((error: unknown) => error);
				}),
			]);
			await rewrite;
		} finally {
			spy.restore();
		}
		if (spy.refused() === 0) throw new Error(`UNKNOWN: the rewrite never reached the store (${spy.calls})`);
		expect({
			batch: settledAs(batch),
			inMemory: JSON.stringify(manager.getEntries()).includes("kept-inside"),
			stored: fs.readFileSync(manager.getSessionFile() as string, "utf8").includes("kept-inside"),
			notices,
			records,
			late: lateNotices(manager),
		}).toEqual({
			batch: "resolved",
			inMemory: true,
			stored: true,
			notices: [`Session persistence failed: disk unplugged. ${RETRY_TEXT}`],
			records: [undefined],
			late: expect.not.arrayContaining([expect.stringContaining("not kept")]),
		});
	});

	// If this regresses, a full rewrite queued while the batch's own write is in flight, which fails after the batch
	// committed, takes the batch's record: every surface says a committed batch was not kept.
	it("keeps the retry text for a rewrite queued behind the batch's write that fails after the batch committed", async () => {
		const { manager, notices, records } = await seededNotices();
		const gate = Promise.withResolvers<void>();
		const spy = refuseMarkedWrite(manager, {
			failMarker: "cache-key-behind",
			refusal: new Error("disk unplugged"),
			holdMarker: "kept-behind",
			gate: gate.promise,
		});
		let batch: PromiseSettledResult<unknown>;
		try {
			const running = manager.appendEntriesAtomically(() => manager.appendCustomEntry("kept-behind", {}));
			const reached = await Promise.race([
				spy.reachedHold.then(() => true),
				running.then(
					() => false,
					() => false,
				),
			]);
			if (!reached) throw new Error(`UNKNOWN: the batch's write never reached the store (${spy.calls})`);
			const rewrite = manager.setTaskPromptCacheKey("cache-key-behind").catch((error: unknown) => error);
			gate.resolve();
			[batch] = await Promise.allSettled([running]);
			await rewrite;
		} finally {
			gate.resolve();
			spy.restore();
		}
		if (spy.refused() === 0) throw new Error(`UNKNOWN: the queued rewrite never reached the store (${spy.calls})`);
		expect({
			batch: settledAs(batch),
			inMemory: JSON.stringify(manager.getEntries()).includes("kept-behind"),
			stored: fs.readFileSync(manager.getSessionFile() as string, "utf8").includes("kept-behind"),
			notices,
			records,
		}).toEqual({
			batch: "resolved",
			inMemory: true,
			stored: true,
			notices: [`Session persistence failed: disk unplugged. ${RETRY_TEXT}`],
			records: [undefined],
		});
	});

	// If this regresses, the queued recovery a batch's own write hands its write conflict to publishes the batch
	// without its record: the recovery's failure rolls the batch back, and observers read that it is retried.
	it("says a batch was not kept when the recovery its own write handed a conflict to fails (SQL storage)", async () => {
		await using db = await openLeaseDb("sqlite", "sqlite");
		const storage = await db.open({ lease: STILL });
		const dir = tempDir();
		const sessions = SessionManager.getDefaultSessionDir(dir, undefined, storage);
		const { manager, notices, records } = await seededNotices(
			SessionManager.create(dir, sessions, storage, { suppressBreadcrumb: true }),
		);
		try {
			const publish = storage.writeLinesAtomic.bind(storage);
			const calls: string[] = [];
			// The batch's write is refused as another writer's change of the file, before it writes anything; the
			// recovery reads the file, finds this session's own records, and publishes the batch, which is refused too.
			const spy = spyOn(storage, "writeLinesAtomic").mockImplementation(async (file, lines, options) => {
				const body = Array.from(lines);
				const batchBody = body.join("").includes("recovered-batch");
				calls.push(batchBody ? "batch-body" : "other");
				if (batchBody && calls.filter(call => call === "batch-body").length === 1) {
					throw new SessionWriteConflictError(file, options?.expectedSize ?? 0, 1);
				}
				if (batchBody) throw new Error("disk unplugged");
				return publish(file, body, options);
			});
			let failure: unknown;
			try {
				failure = await manager
					.appendEntriesAtomically(() => manager.appendCustomEntry("recovered-batch", {}))
					.catch((error: unknown) => error);
			} finally {
				spy.mockRestore();
			}
			if (calls.filter(call => call === "batch-body").length < 2) {
				throw new Error(`UNKNOWN: the batch's write conflict reached no recovery publish (${calls})`);
			}
			expect({
				failure: messageOf(failure),
				inMemory: JSON.stringify(manager.getEntries()).includes("recovered-batch"),
				notices,
				records,
			}).toEqual({
				failure: "disk unplugged",
				inMemory: false,
				notices: [`${BATCH_NOT_KEPT} ${REMOVED_FROM_MEMORY} disk unplugged`],
				records: [{ rolledBack: true, outcomeUnknown: false }],
			});
		} finally {
			await manager.close().catch(() => undefined);
		}
	});

	// A control of the rows above: the same refused rewrite with no batch open gives the retry text.
	it("control: a rewrite refused with no batch open keeps the retry text", async () => {
		const { manager, notices, records } = await seededNotices();
		const spy = refuseMarkedWrite(manager, { failMarker: "cache-key-alone", refusal: new Error("disk unplugged") });
		try {
			await manager.setTaskPromptCacheKey("cache-key-alone").catch(() => undefined);
		} finally {
			spy.restore();
		}
		if (spy.refused() === 0) throw new Error("UNKNOWN: the rewrite never reached the store");
		expect({ notices, records }).toEqual({
			notices: [`Session persistence failed: disk unplugged. ${RETRY_TEXT}`],
			records: [undefined],
		});
	});

	// The positive case of the rows above: their check of the notices sees a batch's own refused write say "not kept".
	it("says the batch's own refused write was not kept", async () => {
		const { manager, notices, records } = await seededNotices();
		const spy = refuseMarkedWrite(manager, { failMarker: "own-batch", refusal: new Error("disk unplugged") });
		let batch: PromiseSettledResult<unknown>;
		try {
			[batch] = await Promise.allSettled([
				manager.appendEntriesAtomically(() => manager.appendCustomEntry("own-batch", {})),
			]);
		} finally {
			spy.restore();
		}
		if (spy.refused() === 0) throw new Error("UNKNOWN: the batch's write never reached the store");
		expect({
			batch: settledAs(batch),
			inMemory: JSON.stringify(manager.getEntries()).includes("own-batch"),
			notices,
			records,
		}).toEqual({
			batch: "Error",
			inMemory: false,
			notices: [`${BATCH_NOT_KEPT} ${REMOVED_FROM_MEMORY} disk unplugged`],
			records: [{ rolledBack: true, outcomeUnknown: false }],
		});
	});

	// If this regresses, a later failure outside any batch that carries the same error object as a failed batch reads
	// as that batch, live or for a surface wired later.
	it("keeps the retry text for a later rewrite refused with the error object a failed batch had", async () => {
		const { manager, notices } = await seededNotices();
		const shared = new Error("disk unplugged (one object)");
		const first = refuseMarkedWrite(manager, { failMarker: "shared-batch", refusal: shared });
		try {
			await manager
				.appendEntriesAtomically(() => manager.appendCustomEntry("shared-batch", {}))
				.catch(() => undefined);
		} finally {
			first.restore();
		}
		if (first.refused() === 0) throw new Error("UNKNOWN: the batch's write never reached the store");
		expect(manager.getPersistenceFailure()).toBeUndefined();
		const second = refuseMarkedWrite(manager, { failMarker: "cache-key-shared", refusal: shared });
		try {
			await manager.setTaskPromptCacheKey("cache-key-shared").catch(() => undefined);
		} finally {
			second.restore();
		}
		if (second.refused() === 0) throw new Error("UNKNOWN: the later rewrite never reached the store");
		expect({ notices, late: lateNotices(manager) }).toEqual({
			notices: [
				`${BATCH_NOT_KEPT} ${REMOVED_FROM_MEMORY} disk unplugged (one object)`,
				`Session persistence failed: disk unplugged (one object). ${RETRY_TEXT}`,
			],
			late: [`Session persistence failed: disk unplugged (one object). ${RETRY_TEXT}`],
		});
	});
});

/** An in-memory backend whose next append, once asked, is refused with a message that names no path. */
class RefusingAppendBackend extends MemoryBackend {
	refuseNextAppend = false;
	refused = 0;

	override append(path: string, line: string): Promise<void> {
		if (!this.refuseNextAppend) return super.append(path, line);
		this.refuseNextAppend = false;
		this.refused++;
		return Promise.reject(new Error("disk unplugged"));
	}
}

describe("a failed write's session file in the notice", () => {
	// If this regresses, a session path with a line break or a terminal escape in it splits the print and RPC stderr
	// notice over lines, or reaches the terminal as a control sequence: the path goes in after the message was cleaned.
	it("shows a failed write's session path on one line, with no control characters", () => {
		const error = new Error("disk unplugged");
		markFailedWrite(error, ["/sessions/a\nb\u001b[31m/c.jsonl"]);
		const notices = [formatPersistenceFailure(error), formatPersistenceDurabilityFailure(error)];
		expect({
			controlCharacters: notices.filter(notice => /[\r\n\t\u001b]/.test(notice)),
			named: notices.every(notice => notice.includes("(session file /sessions/a b")),
		}).toEqual({ controlCharacters: [], named: true });
	});

	// If this regresses, the failure of a queued append, whose store message names no path, reaches the user without
	// the session file it failed to write: a drain, often its only report, names none either.
	it("names the session file of a refused append whose store message names no path", async () => {
		const backend = new RefusingAppendBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		cleanup.push(() => manager.close().catch(() => undefined));
		manager.appendMessage(assistantText("seed"));
		await manager.flush();
		const file = manager.getSessionFile();
		if (!file || !backend.sessions.get(file)?.includes("seed")) throw new Error("UNKNOWN: the seed was not stored");
		captureStderr();
		const { notices } = observeNotices(manager);
		const failed = Promise.withResolvers<void>();
		manager.onPersistenceError(() => failed.resolve());
		backend.refuseNextAppend = true;
		manager.appendMessage({ role: "user", content: "refused append", timestamp: 2 });
		await failed.promise;
		if (backend.refused === 0) throw new Error("UNKNOWN: no append reached the backend");
		const drained = await storage.drain(file).then(
			() => undefined,
			(error: unknown) => error,
		);
		const named = `Session persistence failed: disk unplugged (session file ${file}). ${RETRY_TEXT}`;
		expect({ notices, late: lateNotices(manager), drained: messageOf(drained) }).toEqual({
			notices: [named],
			late: [named],
			drained: "disk unplugged",
		});
	});
});

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function graphemeEnds(text: string): Set<number> {
	const ends = new Set<number>([0]);
	for (const segment of new Intl.Segmenter("en", { granularity: "grapheme" }).segment(text)) {
		ends.add(segment.index + segment.segment.length);
	}
	return ends;
}

/** What is wrong with `detail`, the cut of `message`: a lone surrogate, a split grapheme, a width past the line, no "…". */
function cutProblems(message: string, detail: string): string[] {
	const problems: string[] = [];
	if (LONE_SURROGATE.test(detail)) problems.push("lone surrogate");
	if (!detail.endsWith("…")) problems.push("no ellipsis");
	const kept = detail.slice(0, -1);
	const clean = sanitizeText(message);
	if (!clean.startsWith(kept)) problems.push("not a prefix of the message");
	else if (!graphemeEnds(clean).has(kept.length)) problems.push(`split grapheme at ${kept.length}`);
	if (visibleWidth(detail) > TRUNCATE_LENGTHS.LINE) problems.push(`width ${visibleWidth(detail)}`);
	return problems;
}

describe("a batch notice's cut of a multi-byte store message", () => {
	// If this regresses, the cut of the store's message splits a character or a grapheme, runs past the line, or
	// takes the fixed words that say what became of the batch.
	it.each([
		["an emoji at the cut", `${"x".repeat(108)}${"😀".repeat(5)} tail`],
		["an emoji across the cut", `${"x".repeat(109)}${"😀".repeat(5)} tail`],
		["wide CJK characters", "字".repeat(80)],
		["a ZWJ family sequence", `${"x".repeat(105)}${"👨‍👩‍👧‍👦".repeat(4)} tail`],
		["combining accents", "e\u0301".repeat(140)],
		["flags", `${"x".repeat(106)}${"🇫🇷🇩🇪🇯🇵".repeat(2)} tail`],
	])("keeps the fixed words whole and cuts on a grapheme boundary (%s)", (_, message) => {
		for (const [record, words] of [
			[{ rolledBack: true, outcomeUnknown: false }, `${BATCH_NOT_KEPT} ${REMOVED_FROM_MEMORY} `],
			[{ rolledBack: true, outcomeUnknown: true }, `${BATCH_NOT_KEPT} ${OUTCOME_UNKNOWN} `],
		] as const) {
			const notice = formatPersistenceFailure(new Error(message), record);
			expect(notice.startsWith(words)).toBe(true);
			expect(cutProblems(message, notice.slice(words.length))).toEqual([]);
		}
	});

	// A control of the check above: it catches a cut by UTF-16 code units.
	it("control: the check catches a cut by code units", () => {
		const emoji = `${"x".repeat(109)}${"😀".repeat(5)} tail`;
		expect(cutProblems(emoji, `${emoji.slice(0, 110)}…`)).toContain("lone surrogate");
		const family = `${"x".repeat(105)}${"👨‍👩‍👧‍👦".repeat(4)} tail`;
		expect(cutProblems(family, `${family.slice(0, 108)}…`).join(" ")).toContain("split grapheme");
	});
});

describe("print shutdown with a latched failure", () => {
	// If this regresses, print tells the user that entries are lost when the store may hold them: a batch whose write
	// outcome is unknown can be on disk.
	const marker = "uncertain-commit-already-on-disk";
	const lateRetainedMarker = "retained-entry-already-on-disk";

	it("says the store holds an unknown state, not that entries are lost, when close() rethrows a batch's unknown outcome at shutdown", async () => {
		const manager = await seed(makeSessionManager());
		const file = manager.getSessionFile();
		const storage = manager.getStorage();
		const write = storage.writeLinesAtomic?.bind(storage);
		if (!file || !write) throw new Error("UNKNOWN: no durable session to test");
		const injected = spyOn(storage, "writeLinesAtomic").mockImplementationOnce(async (target, lines, options) => {
			await write(target, lines, options);
			// This entry arrives after the batch body was serialized. Keep it in memory and model a write that
			// reached disk without updating the manager's durability record.
			const entry = manager.getEntry(manager.appendCustomEntry(lateRetainedMarker, {}));
			if (!entry) throw new Error("UNKNOWN: outside entry was not staged");
			fs.appendFileSync(target, `${JSON.stringify(entry)}\n`);
			throw new SessionWriteOutcomeUnknownError(target, new Error("the acknowledgement was lost"));
		});
		try {
			const failure = await manager
				.appendEntriesAtomically(() => manager.appendCustomEntry(marker, {}))
				.catch((error: unknown) => error);
			expect(failure).toBeInstanceOf(SessionPersistenceIndeterminateError);
			expect(manager.getPersistenceFailure() as unknown).toBe(failure);
		} finally {
			injected.mockRestore();
		}
		const latched = manager.getPersistenceFailure();
		let thrownByClose: unknown;
		const writes = failWrites();
		const stderr = captureStderr();
		let exitCode: number;
		try {
			exitCode = await runPrintMode(
				session(manager, {
					dispose: async () => {
						manager.seal();
						try {
							await manager.close();
						} catch (error) {
							thrownByClose = error;
							throw error;
						}
					},
				}),
				{ mode: "text" },
			);
		} finally {
			writes.mockRestore();
		}
		const transcript = fs.readFileSync(file, "utf8");
		const durable = [marker, lateRetainedMarker].every(entry => transcript.includes(entry));
		if (thrownByClose !== latched)
			throw new Error(`UNKNOWN: close did not reject with the batch's latch (${messageOf(thrownByClose)})`);
		const notice = stderr.text();
		expect({
			durable,
			exitCode,
			outcomeUnknown: notice.includes(OUTCOME_UNKNOWN),
			storeUnknown: notice.includes("What the session store holds is unknown"),
			lost: notice.includes("unsaved entries are lost"),
		}).toEqual({ durable: true, exitCode: 1, outcomeUnknown: true, storeUnknown: true, lost: false });
	});

	it("control: says unsaved entries are lost when close() rethrows a refused append at shutdown", async () => {
		const manager = await seed(makeSessionManager());
		const file = manager.getSessionFile();
		if (!file) throw new Error("UNKNOWN: no durable session to test");
		const writes = failWrites();
		const stderr = captureStderr();
		let exitCode: number;
		try {
			manager.appendMessage({ role: "user", content: "confirmed-refusal", timestamp: Date.now() });
			exitCode = await runPrintMode(session(manager), { mode: "text" });
		} finally {
			writes.mockRestore();
		}
		const durable = fs.readFileSync(file, "utf8").includes("confirmed-refusal");
		expect({ durable, exitCode, lost: stderr.text().includes("unsaved entries are lost") }).toEqual({
			durable: false,
			exitCode: 1,
			lost: true,
		});
	});
});
