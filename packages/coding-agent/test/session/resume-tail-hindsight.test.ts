/**
 * A Hindsight retain after a resume that read the session from its newest compaction on sends what it sends after a
 * full resume, in `last-turn` mode and in `append` mode. Each retain reads only its named window entries through the
 * operation-local range reader without loading or splicing history, and the open's own reads match memory-off.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { HindsightConfig } from "@oh-my-pi/pi-coding-agent/hindsight/config";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { appendConfig, cleanUp, FakeBank, Process, startClock, stopClock, tempDir } from "../hindsight-retain-harness";
import { MemoryReadCounter, MemoryWindowFileStorage, type ReadCounts } from "../helpers/memory-window-store";
import { assistant, FullReadStorage, KiB, pathSince, user, withoutResumeRecords } from "./resume-tail-fixture";
import { readFromCutInThisCase } from "../helpers/read-from-cut";

// Cases here that open a session from its newest compaction's cut, the open INFRA-9191 turned off in production, turn
// it on for themselves (`using _cut = readFromCutInThisCase();`). A case without that line runs as production does.

/** Requests and replies of about 3.9 KB each, `label` and their number in their text, until the file holds `bytes` more. */
function pad(manager: SessionManager, bytes: number, label: string): string[] {
	const storage = new FileSessionStorage();
	const file = manager.getSessionFile()!;
	const until = storage.statSync(file).size + bytes;
	const ids: string[] = [];
	for (let n = 0; storage.statSync(file).size < until; n++) {
		const text = `${label} ${n} `.repeat(320);
		ids.push(manager.appendMessage(n % 2 === 0 ? user(text) : assistant(text, "anthropic")));
	}
	return ids;
}

/**
 * A session of about 1.1 MB, written with Hindsight's `config`: 900 KB of older turns, a tool call and 150 KB of
 * recent turns, then a compaction that keeps the last 12 messages. Its last retain marker lies before the cut, after
 * the older turns (`positionBeforeCut`), or after it; the turns after the marker no retain sent yet. The record
 * carries what lies between a position before the cut and the cut, within its size cap. Returns its bytes.
 */
async function writeSession(
	positionBeforeCut: boolean,
	config: Partial<HindsightConfig>,
): Promise<{ file: string; dir: string; bytes: Uint8Array }> {
	const dir = tempDir();
	const bank = new FakeBank();
	const omp = new Process(SessionManager.create(dir.path(), dir.join("sessions")), bank, config);
	const manager = omp.sessionManager;
	await manager.ensureOnDisk();
	pad(manager, 900 * KiB, "older");
	if (positionBeforeCut) {
		omp.userTurn("question before the cut");
		await omp.endTurn();
	}
	manager.appendMessage(user("run the build"));
	manager.appendMessage({
		...assistant("", "anthropic"),
		content: [{ type: "toolCall", id: "call-build", name: "bash", arguments: { command: "make" } }],
		stopReason: "toolUse",
	});
	manager.appendMessage({
		role: "toolResult",
		toolCallId: "call-build",
		toolName: "bash",
		content: [{ type: "text", text: "the build's output" }],
		isError: false,
		timestamp: Date.now(),
	});
	const recent = pad(manager, 150 * KiB, "recent");
	manager.appendCompaction("summary", undefined, recent.at(-12)!, 1000);
	if (!positionBeforeCut) {
		omp.userTurn("question after the cut");
		await omp.endTurn();
	}
	// Turns no retain sent yet: the next retain sends them, and everything after the position.
	manager.appendMessage(user("question not yet retained"));
	omp.reply("reply not yet retained");
	expect(bank.requests.length).toBeGreaterThan(0);
	const file = manager.getSessionFile()!;
	await omp.exit();
	return { file, dir: dir.path(), bytes: await Bun.file(file).bytes() };
}

/**
 * What the next retain sends after a resume of `session` from `storage`, with Hindsight's `config`. The full resume
 * reads the stored bytes without their resume records ({@link withoutResumeRecords}): a full open, which starts no
 * reader from the record.
 */
async function retainAfterResume(
	session: { file: string; dir: string; bytes: Uint8Array },
	storage: SessionStorage,
	expected: "partial" | "full",
	config: Partial<HindsightConfig>,
	counter?: MemoryReadCounter,
): Promise<{
	transcript: string;
	loadHistoryCalls: number;
	historyLoaded: boolean;
	openReads?: ReadCounts;
	retainReads?: ReadCounts;
}> {
	await Bun.write(session.file, expected === "full" ? withoutResumeRecords(session.bytes) : session.bytes);
	const before = { ...SessionManager.transcriptLoads };
	counter?.start();
	const manager = await SessionManager.open(session.file, `${session.dir}/sessions`, storage);
	const openReads = counter?.stop();
	expect(pathSince(before)).toBe(expected);
	const loadHistory = vi.spyOn(manager, "loadHistory");
	const bank = new FakeBank();
	const omp = new Process(manager, bank, config);
	counter?.start();
	await omp.endTurn();
	const retainReads = counter?.stop();
	const loadHistoryCalls = loadHistory.mock.calls.length;
	const historyLoaded = manager.isHistoryLoaded();
	await omp.exit();
	return {
		transcript: bank.requests.map(request => request.transcript).join("\n---\n"),
		loadHistoryCalls,
		historyLoaded,
		openReads,
		retainReads,
	};
}

async function openMemoryOffReads(session: { file: string; dir: string; bytes: Uint8Array }): Promise<ReadCounts> {
	await Bun.write(session.file, session.bytes);
	const counter = new MemoryReadCounter();
	const storage = new MemoryWindowFileStorage(counter);
	counter.start();
	const manager = await SessionManager.open(session.file, `${session.dir}/sessions`, storage);
	const reads = counter.stop();
	await manager.close();
	return reads;
}

for (const [mode, config] of [
	["last-turn", {}],
	["append", appendConfig()],
] as const) {
	describe(`a ${mode} Hindsight retain after a partial resume`, () => {
		afterEach(async () => {
			stopClock();
			await cleanUp();
		});

		it("reads only its named older entries without splicing when its position lies before the cut, and sends what a full resume sends", async () => {
			using _cut = readFromCutInThisCase();
			startClock();
			const session = await writeSession(true, config);
			const memoryOffOpen = await openMemoryOffReads(session);
			startClock();
			const counter = new MemoryReadCounter();
			const partial = await retainAfterResume(
				session,
				new MemoryWindowFileStorage(counter),
				"partial",
				config,
				counter,
			);
			startClock();
			const full = await retainAfterResume(session, new FullReadStorage(), "full", config);
			expect(full.transcript).toContain("question not yet retained");
			// Every message after the position goes out, and none before it.
			expect(full.transcript).toContain("recent 0 ");
			expect(full.transcript).not.toContain("older 0 ");
			expect(partial.transcript).toBe(full.transcript);
			expect(partial.loadHistoryCalls).toBe(0);
			expect(partial.historyLoaded).toBe(false);
			expect(partial.openReads).toEqual(memoryOffOpen);
			expect(partial.retainReads!.calls).toBeGreaterThan(0);
			expect(partial.retainReads!.bytes).toBeGreaterThan(0);
			expect(partial.retainReads!.bytes).toBeLessThan(session.bytes.byteLength);
		}, 120_000);

		it("splices no history when its position lies after the cut too, and sends what a full resume sends", async () => {
			using _cut = readFromCutInThisCase();
			startClock();
			const session = await writeSession(false, config);
			const memoryOffOpen = await openMemoryOffReads(session);
			startClock();
			const counter = new MemoryReadCounter();
			const partial = await retainAfterResume(
				session,
				new MemoryWindowFileStorage(counter),
				"partial",
				config,
				counter,
			);
			startClock();
			const full = await retainAfterResume(session, new FullReadStorage(), "full", config);
			expect(partial.loadHistoryCalls).toBe(0);
			expect(partial.historyLoaded).toBe(false);
			expect(partial.openReads).toEqual(memoryOffOpen);
			expect(partial.retainReads!.bytes).toBeLessThan(session.bytes.byteLength);
			expect(full.transcript).toContain("question not yet retained");
			expect(partial.transcript).toBe(full.transcript);
		}, 120_000);
	});
}
