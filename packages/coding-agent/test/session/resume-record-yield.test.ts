/**
 * A compaction core appends through `SessionManager.appendCompactionBuilt` has its resume record built first, from
 * every entry, giving the event loop a turn every slice; the entries appended meanwhile are stored before the
 * compaction, and the record covers exactly the entries before the cut the compaction has when it is appended. A change
 * in place to an entry before the cut during the build leads to another build or to no record; a leaf that left the
 * branch leads to no record; a dispose, a switch or a cancel leads to no compaction at all. Each holds also where the
 * event lands at the end of the build, before the append, and where two builds end in the same turn.
 */
import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type {
	CompactionEntry,
	CustomMessageEntry,
	ResumeRecord,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	decodeReducerState,
	registerSessionReducer,
	type SessionReducer,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { buildResumeRecordCandidate, buildResumeRecordSteps } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as utils from "@oh-my-pi/pi-utils";
import { EVENT_LOOP_SLICE_MS, runInSlices } from "@oh-my-pi/pi-utils/event-loop-slice";
import {
	boundsSessionText,
	EVERY_TYPE,
	SLOW_KEY_MS,
	SLOW_TYPE,
	slowKeyHook,
	slowSessionText,
	storedCompaction,
	storedEntries,
	watchEventLoop,
} from "./resume-record-yield-fixture";

/** Entries whose carry key the build asks twice each: a build from every entry of them takes about 0.6 s. */
const SLOW_ENTRIES = 300;
/** The longest turn the build may hold: a slice, one entry's work, and a margin for the timer and a collection. */
const LONGEST_HOLD_MS = EVENT_LOOP_SLICE_MS + 2 * SLOW_KEY_MS + 100;
const NOW = Date.parse("2026-12-02T00:00:00.000Z");
const SESSION_ID = "01a1f200-0000-7000-8000-0000000000y1";
/** The microtask depths an event lands at the end of a build: 1 before its checks, the others after them. */
const BOUNDARY_DEPTHS = [1, 2, 3];
const CHANGED = "changed at the end of the build";

let dirs: TempDir[] = [];

afterEach(async () => {
	setSystemTime();
	for (const dir of dirs) await dir.remove();
	dirs = [];
});

/** `text`, a session file in a directory of its own, opened. */
async function openSession(text: string) {
	const dir = TempDir.createSync("@omp-resume-yield-");
	dirs.push(dir);
	const file = path.join(dir.path(), `2026-12-01T00-00-00-000Z_${SESSION_ID}.jsonl`);
	await Bun.write(file, text);
	const manager = await SessionManager.open(file, dir.path(), new FileSessionStorage(), { suppressBreadcrumb: true });
	return { manager, file, dir };
}

/** A session of {@link SLOW_ENTRIES} entries of `type` before its kept turn, opened. */
async function openSlowSession(type = SLOW_TYPE) {
	const session = slowSessionText(SESSION_ID, "/project", SLOW_ENTRIES, type);
	return { ...session, ...(await openSession(session.text)) };
}

function user(content: string) {
	return { role: "user" as const, content, timestamp: Date.now() };
}

/** The record `file` stores for compaction `id`. */
async function storedRecord(manager: SessionManager, file: string, id: string): Promise<ResumeRecord | undefined> {
	await manager.flush();
	return storedCompaction(await Bun.file(file).text(), id).resume;
}

/**
 * `run()` under a clock that stands still: no slice of the event loop ends, so a build runs to its end inside its call,
 * and what it queues runs between its last step and the checks and the append that follow.
 */
async function underStillClock<T>(run: () => Promise<T>): Promise<T> {
	const clock = vi.spyOn(performance, "now").mockReturnValue(performance.now());
	try {
		return await run();
	} finally {
		clock.mockRestore();
	}
}

/** `event`, once `depth` microtasks, each queued by the one before, have run. */
function afterMicrotasks(depth: number, event: () => void): void {
	if (depth === 0) event();
	else queueMicrotask(() => afterMicrotasks(depth - 1, event));
}

/** An in-memory session of three entries, every one of which a record carries, then its kept turn. */
function smallCarriedSession() {
	const manager = SessionManager.inMemory("/project");
	const slowIds = [0, 1, 2].map(index => manager.appendCustomMessageEntry(EVERY_TYPE, `slow note ${index}`, false));
	return { manager, slowIds, keptId: manager.appendMessage(user("kept turn")) };
}

/**
 * The id `appendCompactionBuilt` resolves where `event` runs `depth` microtasks after the build's first carry key, under
 * a still clock, and whether the event found the compaction not yet appended: where it did, the event's route was due.
 */
async function buildWithEventAtEnd(
	manager: SessionManager,
	keptId: string,
	depth: number,
	event: () => void,
	signal?: AbortSignal,
): Promise<{ id: string | undefined; beforeAppend: boolean }> {
	const ran = Promise.withResolvers<boolean>();
	slowKeyHook.once = () =>
		afterMicrotasks(depth, () => {
			const beforeAppend = !manager.getEntries().some(entry => entry.type === "compaction");
			event();
			ran.resolve(beforeAppend);
		});
	const id = await underStillClock(() =>
		manager.appendCompactionBuilt("summary", undefined, keptId, 1000, {}, signal),
	);
	if (slowKeyHook.once) {
		slowKeyHook.once = undefined;
		throw new Error("Expected the build to ask a carry key");
	}
	const beforeAppend = await ran.promise;
	if (depth === 1 && !beforeAppend) throw new Error("Expected an event one microtask deep to land before the append");
	return { id, beforeAppend };
}

async function buildWithFinalSettings(
	manager: SessionManager,
	keptId: string,
	event: () => void,
	signal?: AbortSignal,
	serializeSettings = false,
	initialSettings = false,
	preserveData?: Record<string, unknown>,
): Promise<string | undefined> {
	let armed = initialSettings;
	let pending: (() => void) | undefined = event;
	const runPending = (): void => {
		if (!armed || !pending) return;
		const run = pending;
		pending = undefined;
		run();
	};
	const serializedSettings = {
		get value() {
			runPending();
			return "unchanged";
		},
	};
	registerSessionReducer(
		{
			id: "test.resume-record-yield.final-settings",
			version: 1,
			scope: "file",
			retains: "nothing",
			init: () => null,
			step: () => {},
			bound: state => {
				// The build finishes before this microtask, so only its final identity check can run the event.
				if (pending) queueMicrotask(() => (armed = true));
				return state;
			},
			read: () => undefined,
			validate: (state): state is null => state === null,
		},
		{
			settings: () => {
				if (serializeSettings) return serializedSettings;
				runPending();
				return "unchanged";
			},
		},
	);
	try {
		const id = await underStillClock(() =>
			manager.appendCompactionBuilt("summary", undefined, keptId, 1000, { preserveData }, signal),
		);
		if (pending !== undefined) throw new Error("Expected the final reducer settings callback to run");
		return id;
	} finally {
		pending = undefined;
	}
}

describe("a resume record built before its compaction is appended", () => {
	it("gives the event loop a turn every slice while it builds", async () => {
		const { manager, file, keptId } = await openSlowSession();
		const watch = watchEventLoop();
		const id = await manager.appendCompactionBuilt("summary", undefined, keptId, 1000);
		const longest = watch.stop();
		if (!id) throw new Error("Expected the compaction to be appended");
		const record = await storedRecord(manager, file, id);
		await manager.close();

		expect(longest).toBeLessThan(LONGEST_HOLD_MS);
		expect(record?.entryCount).toBe(SLOW_ENTRIES);
	}, 30_000);

	it.each(["prior carried snapshots", "selected carried isolation"])(
		"lets timers run between %s instead of batching every copy in one slice",
		async phase => {
			const manager = SessionManager.inMemory("/project");
			const customType = "test.resume-record-yield.snapshot-slices";
			registerCarryRule(customType, "all");
			const count = 180;
			for (let index = 0; index < count; index++) {
				manager.appendCustomMessageEntry(customType, `carried ${index}`, false);
			}
			const keptId = manager.appendMessage(user("first kept turn"));
			manager.appendCompaction("first summary", undefined, keptId, 1000);
			const nextKept = manager.appendMessage(user("next kept turn"));
			const entries = manager.getEntries();
			const draft: CompactionEntry = {
				type: "compaction",
				id: "nextcomp",
				parentId: nextKept,
				timestamp: new Date().toISOString(),
				summary: "next summary",
				firstKeptEntryId: nextKept,
				tokensBefore: 1000,
			};
			let completed = 0;
			let atTimer: number | undefined;
			// A real timer must run while snapshot work remains; a fake clock cannot expose event-loop starvation.
			const expensiveUnit = (): void => {
				if (completed === 0)
					setTimeout(() => {
						atTimer = completed;
					}, 0);
				const end = Bun.nanoseconds() + 1_000_000;
				while (Bun.nanoseconds() < end) {}
				completed++;
			};
			const clone = utils.cloneJsonTree;
			const isolation =
				phase === "selected carried isolation"
					? vi.spyOn(utils, "cloneJsonTree").mockImplementation(value => {
							expensiveUnit();
							return clone(value);
						})
					: undefined;
			const watch = watchEventLoop();
			let record: ResumeRecord | undefined;
			try {
				record = await runInSlices(
					buildResumeRecordSteps({
						sessionId: manager.getSessionId(),
						entries,
						path: manager.getBranch(),
						compaction: draft,
						held: id => manager.getEntry(id),
						copy: entry => {
							if (phase === "prior carried snapshots" && entry.type === "custom_message") expensiveUnit();
							return structuredClone(entry);
						},
					}),
				);
			} finally {
				isolation?.mockRestore();
				await manager.close();
			}
			const longest = watch.stop();

			expect(atTimer).toBeDefined();
			expect(atTimer!).toBeLessThan(count);
			expect(longest).toBeLessThan(LONGEST_HOLD_MS);
			expect(record?.carried.length).toBe(count);
		},
		30_000,
	);

	it("stores the record a synchronous build stores where each unit runs in a turn of its own", async () => {
		setSystemTime(new Date(NOW));
		const session = boundsSessionText(SESSION_ID, "/project", 20);
		const atOnce = await openSession(session.text);
		const atOnceId = atOnce.manager.appendCompaction("summary", undefined, session.keptId, 1000);
		const expected = await storedRecord(atOnce.manager, atOnce.file, atOnceId);
		await atOnce.manager.close();
		if (!expected) throw new Error("Expected the synchronous build to store a record");

		const { manager, file } = await openSession(session.text);
		let turns = 0;
		let building = true;
		const tick = (): void => {
			turns++;
			if (building) setImmediate(tick);
		};
		setImmediate(tick);
		// Each check after the first of a turn finds the slice spent, so each unit, a step of a bound among them, waits
		// for a turn of its own.
		let clock = performance.now();
		const spent = vi.spyOn(performance, "now").mockImplementation(() => (clock += EVENT_LOOP_SLICE_MS));
		let id: string | undefined;
		try {
			id = await manager.appendCompactionBuilt("summary", undefined, session.keptId, 1000);
		} finally {
			spent.mockRestore();
			building = false;
		}
		if (!id) throw new Error("Expected the compaction to be appended");
		const record = await storedRecord(manager, file, id);
		const entries = manager.getEntries().length;
		await manager.close();

		expect(turns).toBeGreaterThan(entries);
		expect(record).toEqual(expected as ResumeRecord);
	}, 60_000);

	it("stores the entries appended while it builds before the compaction, and keeps them out of its record", async () => {
		setSystemTime(new Date(NOW));
		const atCut = await openSlowSession();
		const atCutId = atCut.manager.appendCompaction("summary", undefined, atCut.keptId, 1000);
		const expected = await storedRecord(atCut.manager, atCut.file, atCutId);
		await atCut.manager.close();

		const { manager, file, keptId } = await openSlowSession();
		const built = manager.appendCompactionBuilt("summary", undefined, keptId, 1000);
		const later = manager.appendMessage(user("appended while the record is built"));
		const id = await built;
		if (!id) throw new Error("Expected the compaction to be appended");
		const record = await storedRecord(manager, file, id);
		const ids = storedEntries(await Bun.file(file).text()).map(entry => entry.id);
		await manager.close();

		expect(ids.indexOf(later)).toBeGreaterThan(-1);
		expect(ids.indexOf(later)).toBeLessThan(ids.indexOf(id));
		expect(record).toEqual(expected as ResumeRecord);
	}, 30_000);

	it.each([
		{ name: "ordinary", preserveData: undefined, through: "none", provider: "anthropic" },
		{
			name: "direct Anthropic",
			preserveData: { anthropicCompaction: { provider: "anthropic", content: "native summary", exactTail: true } },
			through: "none",
			provider: "anthropic",
		},
		{
			name: "Anthropic replay-through",
			preserveData: { anthropicCompaction: { provider: "anthropic", content: "native summary", exactTail: true } },
			through: "leaf",
			provider: "anthropic",
		},
		{
			name: "direct OpenAI",
			preserveData: { openaiRemoteCompaction: { provider: "openai", replacementHistory: [] } },
			through: "none",
			provider: "openai",
		},
		{
			name: "OpenAI replay-through",
			preserveData: { openaiRemoteCompaction: { provider: "openai", replacementHistory: [] } },
			through: "leaf",
			provider: "openai",
		},
		{
			name: "OpenAI earlier replay-through",
			preserveData: { openaiRemoteCompaction: { provider: "openai", replacementHistory: [] } },
			through: "earlier",
			provider: "openai",
		},
	])(
		"pins the $name compaction to its snapshot and keeps every later entry in context",
		async ({ preserveData, through, provider }) => {
			const model = getBundledModel(provider, provider === "openai" ? "gpt-5.5" : "claude-sonnet-4-5");
			if (!model) throw new Error(`Expected a bundled ${provider} model`);
			setSystemTime(new Date(NOW));
			const atCut = await openSlowSession();
			await atCut.manager.ensureOnDisk();
			const options = {
				preserveData,
				providerReplayThroughEntryId:
					through === "leaf" ? atCut.manager.getLeafId()! : through === "earlier" ? atCut.keptId : undefined,
			};
			const expectedId = atCut.manager.appendCompaction("summary", undefined, "", 1000, options);
			const expected = await storedRecord(atCut.manager, atCut.file, expectedId);
			await atCut.manager.close();
			if (!expected) throw new Error("Expected a snapshot resume record");

			const { manager, file } = await openSlowSession();
			await manager.ensureOnDisk();
			const leaf = manager.getLeafId()!;
			const built = manager.appendCompactionBuilt("summary", undefined, "", 1000, options);
			const first = manager.appendMessage(user("appended while the record is built"));
			const second = manager.appendCustomMessageEntry(SLOW_TYPE, "a later custom message", false);
			const id = await built;
			if (!id) throw new Error("Expected the compaction to be appended");
			const record = await storedRecord(manager, file, id);
			const compaction = storedCompaction(await Bun.file(file).text(), id);

			expect(manager.buildSessionContext({ model, transcript: false }).messages).toEqual([
				expect.objectContaining({
					role: "compactionSummary",
					summary: "summary",
					...(preserveData && {
						providerPayload: expect.objectContaining({
							type: provider === "openai" ? "openaiResponsesHistory" : "anthropicCompaction",
						}),
					}),
				}),
				...(through === "earlier"
					? [expect.objectContaining({ role: "assistant", content: [{ type: "text", text: "kept answer" }] })]
					: []),
				expect.objectContaining({ role: "user", content: "appended while the record is built" }),
				expect.objectContaining({ role: "custom", customType: SLOW_TYPE, content: "a later custom message" }),
			]);
			expect(compaction.firstKeptEntryId).toBe(through === "earlier" ? "" : first);
			expect(compaction.providerReplayThroughEntryId).toBe(
				options.providerReplayThroughEntryId ?? (provider === "openai" ? leaf : undefined),
			);
			expect(record?.cutEntryId).toBe(through === "earlier" ? "answ0001" : first);
			expect({ ...record, cutEntryId: "" }).toEqual({ ...expected, cutEntryId: "" });
			const ids = storedEntries(await Bun.file(file).text()).map(entry => entry.id);
			expect(ids.indexOf(first)).toBeLessThan(ids.indexOf(second));
			expect(ids.indexOf(second)).toBeLessThan(ids.indexOf(id));
			await manager.close();
		},
		30_000,
	);

	it("cancels a native build without a snapshot leaf rather than hiding its first appended turn", async () => {
		const manager = SessionManager.inMemory("/project");
		const built = manager.appendCompactionBuilt("summary", undefined, "", 1000, {
			preserveData: { openaiRemoteCompaction: { provider: "openai", replacementHistory: [] } },
		});
		const ordinary = manager.appendMessage(user("the first turn stays"));

		expect(await built).toBeUndefined();
		expect(manager.getEntries().map(entry => entry.id)).toEqual([ordinary]);
		await manager.close();
	});

	it.each([
		{ name: "ordinary", preserveData: undefined },
		{
			name: "direct Anthropic",
			preserveData: { anthropicCompaction: { provider: "anthropic", content: "native summary", exactTail: true } },
		},
	])("keeps an initial-settings turn in $name model context", async ({ preserveData }) => {
		const { manager } = smallCarriedSession();
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected a bundled Anthropic model");
		let later: string | undefined;
		const id = await buildWithFinalSettings(
			manager,
			"",
			() => {
				later = manager.appendMessage(user("appended by initial settings"));
			},
			undefined,
			false,
			true,
			preserveData,
		);
		if (!id) throw new Error("Expected a compaction to be appended");
		const compaction = manager.getEntry(id);
		if (compaction?.type !== "compaction") throw new Error("Expected a compaction entry");

		expect(manager.buildSessionContext({ model, transcript: false }).messages).toEqual([
			expect.objectContaining({ role: "compactionSummary", summary: "summary" }),
			expect.objectContaining({ role: "user", content: "appended by initial settings" }),
		]);
		expect(compaction.firstKeptEntryId).toBe(later!);
		expect(compaction.resume?.entryCount).toBe(4);
		expect(compaction.resume?.cutEntryId).toBe(later);
		await manager.close();
	});

	it("does not invoke an armed caller getter or retain mutable payloads after copying", async () => {
		const { manager, keptId } = smallCarriedSession();
		const cancel = new AbortController();
		let armed = false;
		let lateReads = 0;
		const details = { nested: { value: "captured details" } };
		const preserveData = {
			nested: { value: "captured preserve data" },
			get openaiRemoteCompaction() {
				if (armed) {
					lateReads++;
					cancel.abort();
				}
				return undefined;
			},
		};
		const built = manager.appendCompactionBuilt(
			"summary",
			undefined,
			keptId,
			1000,
			{ details, preserveData },
			cancel.signal,
		);
		armed = true;
		details.nested.value = "caller changed details";
		preserveData.nested.value = "caller changed preserve data";
		const id = await built;
		if (cancel.signal.aborted) expect(manager.getEntries().some(entry => entry.type === "compaction")).toBe(false);
		expect(lateReads).toBe(0);
		expect(cancel.signal.aborted).toBe(false);
		if (!id) throw new Error("Expected an un-aborted compaction to be appended");
		const compaction = manager.getEntry(id);
		if (compaction?.type !== "compaction") throw new Error("Expected a compaction entry");
		expect(compaction.details).toEqual({ nested: { value: "captured details" } });
		expect(compaction.preserveData).toEqual({ nested: { value: "captured preserve data" } });
		await manager.close();
	});

	it("appends nothing when copying a caller payload aborts the build", async () => {
		const { manager, keptId } = smallCarriedSession();
		const cancel = new AbortController();
		const id = await manager.appendCompactionBuilt(
			"summary",
			undefined,
			keptId,
			1000,
			{
				details: {
					get value() {
						cancel.abort();
						return "captured";
					},
				},
			},
			cancel.signal,
		);

		expect(manager.getEntries().some(entry => entry.type === "compaction")).toBe(false);
		expect(id).toBeUndefined();
		await manager.close();
	});

	it.each([
		{ name: "ordinary", provider: "anthropic", native: "none", earlier: false },
		{ name: "direct OpenAI", provider: "openai", native: "openai", earlier: false },
		{ name: "direct Anthropic", provider: "anthropic", native: "anthropic", earlier: false },
		{ name: "earlier-through OpenAI", provider: "openai", native: "openai", earlier: true },
		{ name: "earlier-through Anthropic", provider: "anthropic", native: "anthropic", earlier: true },
	])(
		"preserves the stored $name payload when no entry is appended during the build",
		async ({ provider, native, earlier }) => {
			setSystemTime(new Date(NOW));
			const session = slowSessionText(SESSION_ID, "/project", 0);
			const model = getBundledModel(provider, provider === "openai" ? "gpt-5.5" : "claude-sonnet-4-5");
			if (!model) throw new Error(`Expected a bundled ${provider} model`);
			const options = {
				details: { nested: ["unchanged"] },
				preserveData:
					native === "openai"
						? { openaiRemoteCompaction: { provider: "openai", replacementHistory: [] } }
						: native === "anthropic"
							? { anthropicCompaction: { provider: "anthropic", content: "native summary", exactTail: true } }
							: undefined,
				providerReplayThroughEntryId: earlier ? session.keptId : undefined,
			};
			const atOnce = await openSession(session.text);
			const expectedId = atOnce.manager.appendCompaction("summary", "short summary", "", 1000, options);
			await atOnce.manager.flush();
			const expected = storedCompaction(await Bun.file(atOnce.file).text(), expectedId);
			const expectedContext = atOnce.manager.buildSessionContext({ model, transcript: false }).messages;
			await atOnce.manager.close();
			const { manager, file } = await openSession(session.text);
			try {
				const id = await manager.appendCompactionBuilt("summary", "short summary", "", 1000, options);
				if (!id) throw new Error("Expected a compaction to be appended");
				await manager.flush();
				const actual = storedCompaction(await Bun.file(file).text(), id);
				const {
					id: _id,
					parentId: _parent,
					timestamp: _time,
					runtime: _runtime,
					resume: _resume,
					...payload
				} = actual;
				const {
					id: _expectedId,
					parentId: _expectedParent,
					timestamp: _expectedTime,
					runtime: _expectedRuntime,
					resume: _expectedResume,
					...expectedPayload
				} = expected;
				expect(payload).toEqual(expectedPayload);
				expect(manager.buildSessionContext({ model, transcript: false }).messages).toEqual(expectedContext);
				expect({ ...actual.resume, cutEntryId: "" }).toEqual({ ...expected.resume, cutEntryId: "" });
			} finally {
				await manager.close();
			}
		},
	);

	it.each(["OpenAI", "Anthropic"])("cancels an off-path %s replay-through used by model context", async provider => {
		const { manager, slowIds } = smallCarriedSession();
		const model = getBundledModel(
			provider === "OpenAI" ? "openai" : "anthropic",
			provider === "OpenAI" ? "gpt-5.5" : "claude-sonnet-4-5",
		);
		if (!model) throw new Error(`Expected a bundled ${provider} model`);
		const built = manager.appendCompactionBuilt("summary", undefined, "", 1000, {
			providerReplayThroughEntryId: manager.getLeafId()!,
			preserveData:
				provider === "OpenAI"
					? { openaiRemoteCompaction: { provider: "openai", replacementHistory: [] } }
					: { anthropicCompaction: { provider: "anthropic", content: "native summary", exactTail: true } },
		});
		manager.branch(slowIds[0]!);
		const expected = manager.buildSessionContext({ model, transcript: false }).messages;
		const id = await built;

		expect(manager.buildSessionContext({ model, transcript: false }).messages).toEqual(expected);
		expect(manager.getEntries().some(entry => entry.type === "compaction")).toBe(false);
		expect(id).toBeUndefined();
		await manager.close();
	});

	it("keeps a branch-off turn in model context when its new kept boundary is on the live path", async () => {
		const { manager, slowIds } = smallCarriedSession();
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected a bundled Anthropic model");
		const built = manager.appendCompactionBuilt("summary", undefined, "", 1000);
		manager.branch(slowIds[0]!);
		const later = manager.appendMessage(user("the branched turn stays"));
		const id = await built;
		if (!id) throw new Error("Expected a compaction to be appended");
		const compaction = manager.getEntry(id);
		if (compaction?.type !== "compaction") throw new Error("Expected a compaction entry");

		expect(manager.buildSessionContext({ model, transcript: false }).messages).toEqual([
			expect.objectContaining({ role: "compactionSummary", summary: "summary" }),
			expect.objectContaining({ role: "user", content: "the branched turn stays" }),
		]);
		expect(compaction.firstKeptEntryId).toBe(later);
		expect(compaction.resume).toBeUndefined();
		await manager.close();
	});

	it("cancels when an initially pinned callback turn leaves the live path", async () => {
		const { manager } = smallCarriedSession();
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected a bundled Anthropic model");
		const leaf = manager.getLeafId()!;
		let expected: AgentMessage[] = [];
		const id = await buildWithFinalSettings(
			manager,
			"",
			() => {
				manager.appendMessage(user("initial callback turn on the abandoned branch"));
				queueMicrotask(() => {
					manager.branch(leaf);
					manager.appendMessage(user("the replacement branch turn stays"));
					expected = manager.buildSessionContext({ model, transcript: false }).messages;
				});
			},
			undefined,
			false,
			true,
		);

		expect(manager.buildSessionContext({ model, transcript: false }).messages).toEqual(expected);
		expect(manager.getEntries().some(entry => entry.type === "compaction")).toBe(false);
		expect(id).toBeUndefined();
		await manager.close();
	});

	it("keeps a direct native initial-settings append outside its snapshot record and in model context", async () => {
		const { manager } = smallCarriedSession();
		const model = getBundledModel("openai", "gpt-5.5");
		if (!model) throw new Error("Expected a bundled OpenAI model");
		let later: string | undefined;
		const id = await buildWithFinalSettings(
			manager,
			"",
			() => {
				later = manager.appendMessage(user("appended by initial settings"));
			},
			undefined,
			false,
			true,
			{ openaiRemoteCompaction: { provider: "openai", replacementHistory: [] } },
		);
		if (!id) throw new Error("Expected a compaction to be appended");
		const compaction = manager.getEntry(id);
		if (compaction?.type !== "compaction") throw new Error("Expected a compaction entry");

		expect(compaction.resume?.entryCount).toBe(4);
		expect(compaction.resume?.cutEntryId).toBe(later);
		expect(manager.buildSessionContext({ model, transcript: false }).messages).toEqual([
			expect.objectContaining({
				role: "compactionSummary",
				providerPayload: expect.objectContaining({ type: "openaiResponsesHistory" }),
			}),
			expect.objectContaining({ role: "user", content: "appended by initial settings" }),
		]);
		await manager.close();
	});

	it("builds again when an entry before the cut changes in place while it builds", async () => {
		const { manager, file, keptId, slowIds } = await openSlowSession(EVERY_TYPE);
		const built = manager.appendCompactionBuilt("summary", undefined, keptId, 1000);
		manager.updateEntryBody(slowIds[0]!, entry => {
			(entry as CustomMessageEntry).content = "changed while the record is built";
		});
		const id = await built;
		if (!id) throw new Error("Expected the compaction to be appended");
		const record = await storedRecord(manager, file, id);
		await manager.close();

		const copy = record?.carried.find(item => item.entry.id === slowIds[0])?.entry as CustomMessageEntry | undefined;
		expect(copy?.content).toBe("changed while the record is built");
	}, 30_000);

	it("leaves the record out when entries before the cut keep changing while it builds", async () => {
		const { manager, file, keptId, slowIds } = await openSlowSession(EVERY_TYPE);
		let round = 0;
		// A real timer on purpose: the change must land during each build's turns of the event loop.
		const changes = setInterval(() => {
			manager.updateEntryBody(slowIds[0]!, entry => {
				(entry as CustomMessageEntry).content = `change ${++round}`;
			});
		}, 20);
		let id: string | undefined;
		try {
			id = await manager.appendCompactionBuilt("summary", undefined, keptId, 1000);
		} finally {
			clearInterval(changes);
		}
		if (!id) throw new Error("Expected the compaction to be appended");
		const record = await storedRecord(manager, file, id);
		await manager.close();

		expect(round).toBeGreaterThan(1);
		expect(record).toBeUndefined();
	}, 30_000);

	it("appends the compaction without a record where the leaf left the branch it was built for", async () => {
		const { manager, file, keptId, slowIds } = await openSlowSession();
		const built = manager.appendCompactionBuilt("summary", undefined, keptId, 1000);
		manager.branch(slowIds[10]!);
		const id = await built;
		if (!id) throw new Error("Expected the compaction to be appended");
		await manager.flush();
		const stored = storedCompaction(await Bun.file(file).text(), id);
		await manager.close();

		expect(stored.parentId).toBe(slowIds[10]);
		expect(stored.resume).toBeUndefined();
	}, 30_000);

	it("cancels a keep-nothing build where the first new file entry is on an abandoned branch", async () => {
		const { manager, file, slowIds } = await openSlowSession();
		const leaf = manager.getLeafId()!;
		const built = manager.appendCompactionBuilt("summary", undefined, "", 1000);
		manager.branch(slowIds[0]!);
		const offBranch = manager.appendMessage(user("the off-branch turn"));
		manager.branch(leaf);
		const later = manager.appendMessage(user("the on-branch turn stays"));
		const expected = manager.buildSessionContext({ transcript: false }).messages;

		expect(await built).toBeUndefined();
		expect(manager.getEntries().some(entry => entry.type === "compaction")).toBe(false);
		expect(manager.getLeafId()).toBe(later);
		const messages = manager.buildSessionContext({ transcript: false }).messages;
		expect(messages).toContainEqual(expect.objectContaining({ role: "user", content: "the on-branch turn stays" }));
		expect(messages).not.toContainEqual(expect.objectContaining({ role: "user", content: "the off-branch turn" }));
		expect(messages).toEqual(expected);
		await manager.flush();
		const entries = storedEntries(await Bun.file(file).text());
		expect(entries.filter(entry => entry.type === "compaction")).toEqual([]);
		expect(entries.filter(entry => entry.id === offBranch || entry.id === later).map(entry => entry.id)).toEqual([
			offBranch,
			later,
		]);
		await manager.close();
	}, 30_000);

	it("appends nothing where the session is disposed while it builds", async () => {
		const { manager, file, keptId } = await openSlowSession();
		const built = manager.appendCompactionBuilt("summary", undefined, keptId, 1000);
		manager.seal();
		await manager.close();
		manager.releaseRetainedEntries();

		expect(await built).toBeUndefined();
		expect(storedEntries(await Bun.file(file).text()).some(entry => entry.type === "compaction")).toBe(false);
	}, 30_000);

	it("appends nothing where another session is switched to while it builds", async () => {
		const { manager, file, keptId } = await openSlowSession();
		const built = manager.appendCompactionBuilt("summary", undefined, keptId, 1000);
		await manager.newSession();
		manager.appendMessage(user("the new session's first turn"));

		expect(await built).toBeUndefined();
		expect(manager.getEntries().some(entry => entry.type === "compaction")).toBe(false);
		expect(storedEntries(await Bun.file(file).text()).some(entry => entry.type === "compaction")).toBe(false);
		await manager.close();
	}, 30_000);

	it("appends nothing where its compaction is cancelled while it builds", async () => {
		const { manager, keptId } = await openSlowSession();
		const cancel = new AbortController();
		const built = manager.appendCompactionBuilt("summary", undefined, keptId, 1000, {}, cancel.signal);
		cancel.abort();

		expect(await built).toBeUndefined();
		expect(manager.getEntries().some(entry => entry.type === "compaction")).toBe(false);
		await manager.close();
	}, 30_000);

	it.each(["keep-nothing", "fixed"])(
		"cancels a %s build when another compaction is appended",
		async cut => {
			const { manager, file, keptId } = await openSlowSession();
			const built = manager.appendCompactionBuilt(
				"cancelled summary",
				undefined,
				cut === "fixed" ? keptId : "",
				1000,
			);
			const ordinary = manager.appendMessage(user("ordinary entry stays"));
			const other = manager.appendCompaction("newer summary", undefined, ordinary, 1000);

			expect(await built).toBeUndefined();
			await manager.flush();
			const entries = storedEntries(await Bun.file(file).text());
			expect(entries.filter(entry => entry.type === "compaction").map(entry => entry.id)).toEqual([other]);
			expect(entries.some(entry => entry.id === ordinary)).toBe(true);
			expect(manager.buildSessionContext().messages).toEqual([
				expect.objectContaining({ role: "compactionSummary", summary: "newer summary" }),
				expect.objectContaining({ role: "user", content: "ordinary entry stays" }),
			]);
			await manager.close();
		},
		30_000,
	);

	it("cancels the later of two asynchronous builds and stores the winner's whole snapshot record", async () => {
		setSystemTime(new Date(NOW));
		const { manager, file } = await openSession(slowSessionText(SESSION_ID, "/project", 0).text);
		const [id, cancelled] = await underStillClock(() =>
			Promise.all([
				manager.appendCompactionBuilt("one", undefined, "", 1000),
				manager.appendCompactionBuilt("two", undefined, "", 1000),
			]),
		);
		expect(cancelled).toBeUndefined();
		if (!id) throw new Error("Expected the first compaction to be appended");
		await manager.flush();
		const text = await Bun.file(file).text();
		const record = storedCompaction(text, id).resume;
		expect(
			storedEntries(text)
				.filter(entry => entry.type === "compaction")
				.map(entry => entry.id),
		).toEqual([id]);
		await manager.close();

		const lines = text.trimEnd().split("\n");
		const at = lines.findIndex(line => line.includes(`"id":"${id}"`));
		const again = await openSession(`${lines.slice(0, at).join("\n")}\n`);
		const expectedId = again.manager.appendCompaction("one", undefined, "", 1000);
		const expected = await storedRecord(again.manager, again.file, expectedId);
		await again.manager.close();

		expect(record?.cutEntryId).toBe(id);
		expect(expected?.cutEntryId).toBe(expectedId);
		expect({ ...record, cutEntryId: "" }).toEqual({ ...expected, cutEntryId: "" });
	}, 30_000);

	it("builds again where an entry before the cut changes at the end of its build", async () => {
		for (const depth of BOUNDARY_DEPTHS) {
			const { manager, slowIds, keptId } = smallCarriedSession();
			const { id, beforeAppend } = await buildWithEventAtEnd(manager, keptId, depth, () =>
				manager.updateEntryBody(slowIds[0]!, entry => {
					(entry as CustomMessageEntry).content = CHANGED;
				}),
			);
			if (!id) throw new Error("Expected the compaction to be appended");
			const record = (manager.getEntry(id) as CompactionEntry).resume;
			const copy = record?.carried.find(item => item.entry.id === slowIds[0])?.entry as
				| CustomMessageEntry
				| undefined;

			expect({ depth, content: copy?.content }).toEqual({ depth, content: beforeAppend ? CHANGED : "slow note 0" });
		}
	});

	it("appends nothing where the session's entries are replaced at the end of its build", async () => {
		for (const depth of BOUNDARY_DEPTHS) {
			const { manager, keptId } = smallCarriedSession();
			const earlier = manager.captureState();
			manager.appendMessage(user("a turn the restore drops"));
			const { id, beforeAppend } = await buildWithEventAtEnd(manager, keptId, depth, () =>
				manager.restoreState(earlier),
			);

			expect({ depth, appended: id !== undefined }).toEqual({ depth, appended: !beforeAppend });
		}
	});

	it("appends nothing where its compaction is cancelled at the end of its build", async () => {
		for (const depth of BOUNDARY_DEPTHS) {
			const { manager, keptId } = smallCarriedSession();
			const cancel = new AbortController();
			const { id, beforeAppend } = await buildWithEventAtEnd(
				manager,
				keptId,
				depth,
				() => cancel.abort(),
				cancel.signal,
			);

			expect({ depth, appended: id !== undefined }).toEqual({ depth, appended: !beforeAppend });
		}
	});

	it("rebuilds when final reducer settings change an entry before the cut without changing their identity", async () => {
		const { manager, slowIds, keptId } = smallCarriedSession();
		const id = await buildWithFinalSettings(manager, keptId, () =>
			manager.updateEntryBody(slowIds[0]!, entry => {
				if (entry.type !== "custom_message") throw new Error("Expected a carried custom message");
				entry.content = CHANGED;
			}),
		);
		if (!id) throw new Error("Expected the compaction to be appended");
		const compaction = manager.getEntry(id);
		if (compaction?.type !== "compaction") throw new Error("Expected a compaction entry");
		const copy = compaction.resume?.carried.find(item => item.entry.id === slowIds[0])?.entry;

		expect(copy?.type === "custom_message" ? copy.content : undefined).toBe(CHANGED);
		await manager.close();
	});

	it("appends nothing when final reducer settings restore entries without changing their identity", async () => {
		const { manager, keptId } = smallCarriedSession();
		const earlier = manager.captureState();
		manager.appendMessage(user("a turn the restore drops"));
		const id = await buildWithFinalSettings(manager, keptId, () => manager.restoreState(earlier));

		expect(id).toBeUndefined();
		expect(manager.getEntries().some(entry => entry.type === "compaction")).toBe(false);
		await manager.close();
	});

	it("appends nothing when final reducer settings abort without changing their identity", async () => {
		const { manager, keptId } = smallCarriedSession();
		const cancel = new AbortController();
		const id = await buildWithFinalSettings(manager, keptId, () => cancel.abort(), cancel.signal);

		expect(id).toBeUndefined();
		expect(manager.getEntries().some(entry => entry.type === "compaction")).toBe(false);
		await manager.close();
	});

	it("keeps a fixed-cut record when final reducer settings append and change only entries after the cut", async () => {
		const { manager, keptId } = smallCarriedSession();
		let later: string | undefined;
		const id = await buildWithFinalSettings(manager, keptId, () => {
			later = manager.appendCustomMessageEntry(EVERY_TYPE, "appended after the cut", false);
			manager.updateEntryBody(keptId, entry => {
				if (entry.type !== "message" || entry.message.role !== "user")
					throw new Error("Expected the kept user turn");
				entry.message.content = "changed kept turn";
			});
		});
		if (!id) throw new Error("Expected the compaction to be appended");
		const compaction = manager.getEntry(id);
		if (compaction?.type !== "compaction") throw new Error("Expected a compaction entry");

		expect(compaction.resume?.cutEntryId).toBe(keptId);
		expect(compaction.resume?.entryCount).toBe(3);
		expect(compaction.resume?.carried.map(item => item.entry.id)).toEqual(
			manager
				.getEntries()
				.slice(0, 3)
				.map(entry => entry.id),
		);
		const ids = manager.getEntries().map(entry => entry.id);
		expect(ids.indexOf(later!)).toBeLessThan(ids.indexOf(id));
		await manager.close();
	});

	it("rebuilds when serializing final reducer settings changes an entry before the cut", async () => {
		const { manager, slowIds, keptId } = smallCarriedSession();
		const id = await buildWithFinalSettings(
			manager,
			keptId,
			() =>
				manager.updateEntryBody(slowIds[0]!, entry => {
					if (entry.type !== "custom_message") throw new Error("Expected a carried custom message");
					entry.content = CHANGED;
				}),
			undefined,
			true,
		);
		if (!id) throw new Error("Expected the compaction to be appended");
		const compaction = manager.getEntry(id);
		if (compaction?.type !== "compaction") throw new Error("Expected a compaction entry");
		const copy = compaction.resume?.carried.find(item => item.entry.id === slowIds[0])?.entry;

		expect(copy?.type === "custom_message" ? copy.content : undefined).toBe(CHANGED);
		await manager.close();
	});

	it("rebuilds when final reducer settings replace a reducer without changing its declared identity", async () => {
		const { manager, keptId } = smallCarriedSession();
		const target: SessionReducer<string, string> = {
			id: "test.resume-record-yield.identity-target",
			version: 1,
			scope: "file",
			retains: "the selected value",
			init: () => "before replacement",
			step: () => {},
			read: state => state,
			validate: (state): state is string => typeof state === "string",
		};
		registerSessionReducer(target);
		const id = await buildWithFinalSettings(manager, keptId, () =>
			registerSessionReducer({ ...target, init: () => "after replacement" }),
		);
		if (!id) throw new Error("Expected the compaction to be appended");
		const compaction = manager.getEntry(id);
		if (compaction?.type !== "compaction" || !compaction.resume)
			throw new Error("Expected a compaction with a resume record");

		expect(decodeReducerState(compaction.resume.reducers, target.id)).toBe("after replacement");
		await manager.close();
	});

	it("cancels when initial reducer settings restore the session before the build snapshot", async () => {
		const { manager, keptId } = smallCarriedSession();
		const earlier = manager.captureState();
		manager.appendMessage(user("a turn the restore drops"));
		const id = await buildWithFinalSettings(
			manager,
			keptId,
			() => manager.restoreState(earlier),
			undefined,
			false,
			true,
		);

		expect(id).toBeUndefined();
		expect(manager.getEntries().some(entry => entry.type === "compaction")).toBe(false);
		await manager.close();
	});

	it("captures body changes made by initial reducer settings before taking the build snapshot", async () => {
		const { manager, slowIds, keptId } = smallCarriedSession();
		const id = await buildWithFinalSettings(
			manager,
			keptId,
			() =>
				manager.updateEntryBody(slowIds[0]!, entry => {
					if (entry.type !== "custom_message") throw new Error("Expected a carried custom message");
					entry.content = "changed by initial settings";
				}),
			undefined,
			false,
			true,
		);
		if (!id) throw new Error("Expected the compaction to be appended");
		const compaction = manager.getEntry(id);
		if (compaction?.type !== "compaction") throw new Error("Expected a compaction entry");
		const copy = compaction.resume?.carried.find(item => item.entry.id === slowIds[0])?.entry;

		expect(copy?.type === "custom_message" ? copy.content : undefined).toBe("changed by initial settings");
		await manager.close();
	});

	it("omits the record when final reducer settings start a patch for an entry before the cut", async () => {
		const { manager, slowIds, keptId } = smallCarriedSession();
		let patched: Promise<void> | undefined;
		const id = await buildWithFinalSettings(manager, keptId, () => {
			patched = manager.patchEntries([{ entryId: slowIds[0]!, entry: { content: "patched by final settings" } }]);
		});
		await patched;
		if (!id) throw new Error("Expected the compaction to be appended");
		const compaction = manager.getEntry(id);
		if (compaction?.type !== "compaction") throw new Error("Expected a compaction entry");

		expect(compaction.resume).toBeUndefined();
		expect(manager.getEntries().some(entry => entry.type === "custom" && entry.customType === "entry_patch")).toBe(
			true,
		);
		await manager.close();
	});

	it("rebuilds when final reducer settings journal a pre-cut patch without a body revision note", async () => {
		const { manager, slowIds, keptId } = smallCarriedSession();
		const id = await buildWithFinalSettings(manager, keptId, () => {
			const entry = manager.getEntry(slowIds[0]!);
			if (entry?.type !== "custom_message") throw new Error("Expected a carried custom message");
			entry.content = "patched by journal record";
			manager.appendCustomEntry("entry_patch", {
				patches: [{ entryId: entry.id, entry: { content: entry.content } }],
			});
		});
		if (!id) throw new Error("Expected the compaction to be appended");
		const compaction = manager.getEntry(id);
		if (compaction?.type !== "compaction") throw new Error("Expected a compaction entry");
		const copy = compaction.resume?.carried.find(item => item.entry.id === slowIds[0])?.entry;

		expect(copy?.type === "custom_message" ? copy.content : undefined).toBe("patched by journal record");
		await manager.close();
	});

	it("carries the journal value when a reducer mutates its input copy", async () => {
		const { manager, slowIds, keptId } = smallCarriedSession();
		const original = manager.getEntry(slowIds[0]!);
		if (original?.type !== "custom_message") throw new Error("Expected a carried message");
		original.details = { nested: { value: "journal details" } };
		registerSessionReducer({
			id: "test.resume-record-yield.mutating-input",
			version: 1,
			scope: "file",
			retains: "nothing",
			init: () => null,
			step: (_state, entry) => {
				if (entry.id === slowIds[0] && entry.type === "custom_message") {
					entry.content = "mutated reducer input";
					const details = entry.details as { nested: { value: string } };
					details.nested.value = "mutated reducer details";
				}
			},
			read: () => undefined,
			validate: (state): state is null => state === null,
		});
		const id = await manager.appendCompactionBuilt("summary", undefined, keptId, 1000);
		if (!id) throw new Error("Expected a compaction");
		const compaction = manager.getEntry(id) as CompactionEntry;
		const entry = compaction.resume?.carried.find(item => item.entry.id === slowIds[0])?.entry;
		expect(entry?.type === "custom_message" ? entry.content : undefined).toBe("slow note 0");
		expect(entry?.type === "custom_message" ? entry.details : undefined).toEqual({
			nested: { value: "journal details" },
		});
		await manager.close();
	});

	it("carries the stored base value when a carry callback mutates its input", async () => {
		const manager = SessionManager.inMemory("/project");
		const customType = "test.resume-record-yield.previous-copy";
		let mutate = false;
		registerCarryRule(customType, {
			rule: "all",
			key: entry => {
				if (mutate && entry.type === "custom_message") {
					entry.content = "mutated carry input";
					const details = entry.details as { nested: { value: string } };
					details.nested.value = "mutated carry details";
				}
				return "key";
			},
		});
		const carriedId = manager.appendCustomMessageEntry(customType, "stored journal value", false, {
			nested: { value: "stored details" },
		});
		const kept = manager.appendMessage(user("kept turn"));
		const firstId = manager.appendCompaction("first summary", undefined, kept, 1000);
		const first = manager.getEntry(firstId) as CompactionEntry;
		const nextKept = manager.appendMessage(user("next kept turn"));
		const tail = manager.getEntries().slice(1);
		const draft: CompactionEntry = {
			type: "compaction",
			id: "nextcomp",
			parentId: nextKept,
			timestamp: new Date().toISOString(),
			summary: "second summary",
			firstKeptEntryId: nextKept,
			tokensBefore: 1000,
		};
		mutate = true;
		const record = buildResumeRecordCandidate({
			sessionId: manager.getSessionId(),
			entries: tail,
			path: tail,
			compaction: draft,
			copy: structuredClone,
			holdsEveryEntry: false,
			now: first.resume!.builtAt,
		});
		const entry = record?.carried.find(item => item.entry.id === carriedId)?.entry;
		expect(entry?.type === "custom_message" ? entry.content : undefined).toBe("stored journal value");
		expect(entry?.type === "custom_message" ? entry.details : undefined).toEqual({
			nested: { value: "stored details" },
		});
		await manager.close();
	});

	it("does not serialize a reducer-retained carried copy after final validation", async () => {
		const { manager, slowIds, keptId } = smallCarriedSession();
		const original = manager.getEntry(slowIds[0]!);
		if (original?.type !== "custom_message") throw new Error("Expected a carried message");
		original.details = { nested: { value: "late getter journal details" } };
		const cancel = new AbortController();
		let retained: CustomMessageEntry | undefined;
		let lateReads = 0;
		registerSessionReducer({
			id: "test.resume-record-yield.retained-copy",
			version: 1,
			scope: "file",
			retains: "nothing",
			init: () => null,
			step: (_state, entry) => {
				if (entry.id === slowIds[0] && entry.type === "custom_message") retained = entry;
			},
			read: () => undefined,
			validate: (state): state is null => state === null,
		});
		const id = await buildWithFinalSettings(
			manager,
			keptId,
			() => {
				if (!retained) throw new Error("Expected the reducer to retain its input copy");
				expect(retained).not.toBe(manager.getEntry(slowIds[0]!));
				const details = retained.details as { nested: { value: string } };
				Object.defineProperty(details.nested, "value", {
					enumerable: true,
					configurable: true,
					get: () => {
						lateReads++;
						cancel.abort();
						return "changed retained details";
					},
				});
				Object.defineProperty(retained, "content", {
					enumerable: true,
					configurable: true,
					get: () => {
						lateReads++;
						cancel.abort();
						return "slow note 0";
					},
				});
			},
			cancel.signal,
		);

		if (cancel.signal.aborted) expect(manager.getEntries().some(entry => entry.type === "compaction")).toBe(false);
		expect(lateReads).toBe(0);
		if (!id) throw new Error("Expected the detached record to append without invoking the retained getter");
		const compaction = manager.getEntry(id);
		if (compaction?.type !== "compaction") throw new Error("Expected a compaction entry");
		const carried = compaction.resume?.carried.find(item => item.entry.id === slowIds[0])?.entry;
		expect(carried?.type === "custom_message" ? carried.content : undefined).toBe("slow note 0");
		expect(carried?.type === "custom_message" ? carried.details : undefined).toEqual({
			nested: { value: "late getter journal details" },
		});
		await manager.close();
	});

	it("appends nothing when preparing an encoded reducer state aborts", async () => {
		const { manager, keptId } = smallCarriedSession();
		const cancel = new AbortController();
		let reads = 0;
		registerSessionReducer({
			id: "test.resume-record-yield.preparation-state",
			version: 1,
			scope: "file",
			retains: "one value",
			init: () => ({
				get value() {
					reads++;
					cancel.abort();
					return "encoded";
				},
			}),
			step: () => {},
			read: () => undefined,
			validate: (state): state is { value: string } => typeof state === "object" && state !== null,
		});
		const id = await underStillClock(() =>
			manager.appendCompactionBuilt("summary", undefined, keptId, 1000, {}, cancel.signal),
		);

		expect(reads).toBeGreaterThan(0);
		expect(cancel.signal.aborted).toBe(true);
		expect(manager.getEntries().some(entry => entry.type === "compaction")).toBe(false);
		expect(id).toBeUndefined();
		await manager.close();
	});

	it("omits a clone record invalidated by a final settings patch on its shared source", async () => {
		const session = slowSessionText(SESSION_ID, "/project", 3, EVERY_TYPE);
		const { manager: source } = await openSession(session.text);
		await source.ensureOnDisk();
		const clone = source.cloneCurrentSession({ persist: false });
		let patched: Promise<void> | undefined;
		try {
			expect(clone.getEntry(session.slowIds[0]!)).toBe(source.getEntry(session.slowIds[0]!));
			const id = await buildWithFinalSettings(clone, session.keptId, () => {
				patched = source.patchEntries([
					{ entryId: session.slowIds[0]!, entry: { content: "changed on shared source" } },
				]);
			});
			await patched;
			if (!id) throw new Error("Expected a compaction to append without an invalid record");
			const compaction = clone.getEntry(id);
			if (compaction?.type !== "compaction") throw new Error("Expected a compaction entry");

			expect(compaction.resume).toBeUndefined();
			const changed = clone.getEntry(session.slowIds[0]!);
			expect(changed?.type === "custom_message" ? changed.content : undefined).toBe("changed on shared source");
		} finally {
			await patched;
			await clone.close();
			await source.close();
		}
	});

	it("cancels when final identity callbacks keep appending beyond its retry", async () => {
		const manager = SessionManager.inMemory("/project");
		const keptId = manager.appendMessage(user("kept turn"));
		let armed = false;
		let calls = 0;
		registerSessionReducer(
			{
				id: "test.resume-record-yield.repeated-final-settings",
				version: 1,
				scope: "file",
				retains: "nothing",
				init: () => null,
				step: () => {},
				bound: state => {
					queueMicrotask(() => {
						armed = true;
					});
					return state;
				},
				read: () => undefined,
				validate: (state): state is null => state === null,
			},
			{
				settings: () => {
					if (armed && calls++ < 3) manager.appendMessage(user("another callback append"));
					return "unchanged";
				},
			},
		);
		try {
			const id = await underStillClock(() => manager.appendCompactionBuilt("summary", undefined, keptId, 1000));
			expect(manager.getEntries().some(entry => entry.type === "compaction")).toBe(false);
			expect(id).toBeUndefined();
		} finally {
			armed = false;
			await manager.close();
		}
	});

	it("rebuilds after an appended journal getter changes carry rules during final preparation", async () => {
		const manager = SessionManager.inMemory("/project");
		const customType = "test.resume-record-yield.journal-settings";
		registerCarryRule(customType, { rule: "all" });
		const carried = manager.appendCustomMessageEntry(customType, "no longer carried after rule change", false);
		const keptId = manager.appendMessage(user("kept turn"));
		let pending = true;
		const id = await buildWithFinalSettings(manager, keptId, () => {
			manager.appendCustomEntry("entry_patch", {
				get patches() {
					if (pending) {
						pending = false;
						registerCarryRule(customType, { rule: "none" });
					}
					return [];
				},
			});
		});
		if (!id) throw new Error("Expected a compaction to be appended");
		const compaction = manager.getEntry(id);
		if (compaction?.type !== "compaction" || !compaction.resume) throw new Error("Expected a resume record");

		expect(compaction.resume.carried.some(item => item.entry.id === carried)).toBe(false);
		await manager.close();
	});

	it("builds again when an entry before the cut is changed in place and the session rewritten while it builds", async () => {
		// In memory, so the rewrite's own note is the only sign of the change: no whole write lands.
		const manager = SessionManager.inMemory("/project");
		const slowIds: string[] = [];
		for (let index = 0; index < SLOW_ENTRIES; index++) {
			slowIds.push(manager.appendCustomMessageEntry(EVERY_TYPE, `slow note ${index}`, false));
		}
		const keptId = manager.appendMessage(user("kept turn"));
		const built = manager.appendCompactionBuilt("summary", undefined, keptId, 1000);
		// A real timer on purpose: the build has copied the first entry by then, so a record that is not built again
		// holds the value from before the change.
		await Bun.sleep(50);
		(manager.getEntry(slowIds[0]!) as CustomMessageEntry).content = "rewritten while the record is built";
		await manager.rewriteEntries();
		const id = await built;
		if (!id) throw new Error("Expected the compaction to be appended");
		const record = (manager.getEntry(id) as CompactionEntry).resume;
		const copy = record?.carried.find(item => item.entry.id === slowIds[0])?.entry as CustomMessageEntry | undefined;

		expect(copy?.content).toBe("rewritten while the record is built");
	}, 30_000);
});
