import { expect, it, vi } from "bun:test";
import * as jsc from "bun:jsc";
import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { coldEntryForPersistence, isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import * as coldEntryPolicy from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { ColdEntryStore, paceCollection } from "@oh-my-pi/pi-coding-agent/session/cold-entry-store";
import { CONTEXT_NOTES_ENTRY_TYPE, MAX_CONTEXT_NOTES_BYTES } from "@oh-my-pi/pi-coding-agent/session/context-notes";
import {
	type CompactionEntry,
	CURRENT_SESSION_VERSION,
	type SessionEntry,
	type SessionHeader,
	type SessionMessageEntry,
	TODO_HUD_STATE_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	type ColdStoreStats,
	SessionEntryIndex,
	SessionManager,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getLatestTodoPhasesFromEntries, getTodoHudVisibility } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { TempDir } from "@oh-my-pi/pi-utils";

const KIB = 1024;
const MIB = 1024 * KIB;
const BODY = "x".repeat(64 * KIB);
const TIMESTAMP = "2026-01-01T00:00:00.000Z";

interface LoadPlan {
	entries: number;
	disagreements: number;
	abandoned: boolean;
	stoppedAt: number | null;
}

function loadPlan(manager: SessionManager): LoadPlan | null | undefined {
	const stats: ColdStoreStats & { loadPlan?: LoadPlan | null } = manager.coldStoreStats();
	return stats.loadPlan;
}

function user(id: string, parentId: string | null, content = id): SessionMessageEntry {
	return { type: "message", id, parentId, timestamp: TIMESTAMP, message: { role: "user", content, timestamp: 1 } };
}

function userChain(prefix: string, count: number, body: string, parentId: string | null = null): SessionMessageEntry[] {
	return Array.from({ length: count }, (_, index) => {
		const id = `${prefix}${index}`;
		return user(id, index === 0 ? parentId : `${prefix}${index - 1}`, `${id} ${body}`);
	});
}

function compaction(id: string, parentId: string, firstKeptEntryId: string): CompactionEntry {
	return {
		type: "compaction",
		id,
		parentId,
		timestamp: TIMESTAMP,
		firstKeptEntryId,
		summary: `${id} ${"s".repeat(KIB)}`,
		tokensBefore: 1000,
	};
}

function lateCompaction(): SessionEntry[] {
	return [
		...userChain("u", 600, BODY),
		compaction("compact", "u599", "u599"),
		user("tail-1", "compact"),
		user("tail-2", "tail-1"),
	];
}

function repeatedCompactions(): SessionEntry[] {
	const entries: SessionEntry[] = [user("u0", null, `u0 ${BODY}`)];
	let parentId = "u0";
	for (let group = 0; group < 5; group++) {
		const messages = userChain(`group-${group}-`, 80, BODY, parentId);
		const cut = compaction(`cut-${group}`, messages[79]!.id, "u0");
		entries.push(...messages, cut);
		parentId = cut.id;
	}
	entries.push(compaction("compact", parentId, "group-4-79"), user("tail-1", "compact"), user("tail-2", "tail-1"));
	return entries;
}

function journalText(dir: string, entries: readonly object[], version = CURRENT_SESSION_VERSION): string {
	const header: SessionHeader = {
		type: "session",
		version,
		id: path.basename(dir),
		timestamp: TIMESTAMP,
		cwd: dir,
	};
	return [header, ...entries].map(record => `${JSON.stringify(record)}\n`).join("");
}

async function writeSession(
	dir: string,
	entries: readonly object[],
	version = CURRENT_SESSION_VERSION,
): Promise<string> {
	const file = path.join(dir, "session.jsonl");
	const bytes = await Bun.write(file, journalText(dir, entries, version));
	expect(bytes).toBeGreaterThan(8 * MIB);
	return file;
}

function open(file: string, coldStore = true): Promise<SessionManager> {
	return SessionManager.open(file, undefined, new FileSessionStorage(), { coldStore, suppressBreadcrumb: true });
}

function serializedBytes(value: unknown): number {
	return Buffer.byteLength(JSON.stringify(value) ?? "");
}

function bodyBytes(entry: SessionEntry): number {
	if (isColdEntry(entry)) return 0;
	switch (entry.type) {
		case "message":
			return serializedBytes("content" in entry.message ? entry.message.content : undefined);
		case "custom_message":
			return serializedBytes(entry.content);
		case "compaction":
			return serializedBytes(entry.preserveData);
		default:
			return 0;
	}
}

interface PassSample {
	entryCount: number;
	maxBodyBytes: number;
	maxEntryBytes: number;
}

type IndexInsertObserver = (index: SessionEntryIndex, entry: SessionEntry, insert: SessionEntryIndex["insert"]) => void;

function scopedObservation<T>(install: (current: () => T | undefined) => () => void) {
	const scopes = new AsyncLocalStorage<{ observation: T | undefined }>();
	let active = 0;
	let restore: (() => void) | undefined;
	// Bun can start another case before a timed-out operation settles. Only its own scope may observe a call.
	// Keep the forwarding hook until every operation using it has settled.
	return async function observe<R>(observation: T, work: () => Promise<R>): Promise<R> {
		if (active === 0) restore = install(() => scopes.getStore()?.observation);
		active++;
		const scope: { observation: T | undefined } = { observation };
		try {
			return await scopes.run(scope, work);
		} finally {
			scope.observation = undefined;
			if (--active === 0) {
				restore?.();
				restore = undefined;
			}
		}
	};
}

const observeIndexInserts = scopedObservation<IndexInsertObserver>(current => {
	const insert = SessionEntryIndex.prototype.insert;
	SessionEntryIndex.prototype.insert = function (entry) {
		const observe = current();
		if (observe) observe(this, entry, insert);
		else insert.call(this, entry);
	};
	return () => {
		SessionEntryIndex.prototype.insert = insert;
	};
});

function openWithIndexObserver(file: string, observe: IndexInsertObserver): Promise<SessionManager> {
	return observeIndexInserts(observe, () => open(file));
}

const observeHydration = scopedObservation<(entry: object) => void>(current => {
	const note = ColdEntryStore.prototype.noteHydration;
	ColdEntryStore.prototype.noteHydration = function (entry) {
		current()?.(entry);
		note.call(this, entry);
	};
	return () => {
		ColdEntryStore.prototype.noteHydration = note;
	};
});

const observeLinkSlices = scopedObservation<(start?: number, end?: number) => void>(current => {
	const slice = Uint32Array.prototype.slice;
	const spy = vi.spyOn(Uint32Array.prototype, "slice").mockImplementation(function (this: Uint32Array, start, end) {
		current()?.(start, end);
		return slice.call(this, start, end);
	});
	return () => spy.mockRestore();
});

const observeColdBoundary = scopedObservation<(entries: readonly SessionEntry[]) => void>(current => {
	const boundary = coldEntryPolicy.coldBoundary;
	const spy = vi.spyOn(coldEntryPolicy, "coldBoundary").mockImplementation((...args) => {
		current()?.(args[0]);
		return boundary(...args);
	});
	return () => spy.mockRestore();
});

/** Observe the real loader's indices in order of first use. */
async function openWithSamples(file: string) {
	const passes: PassSample[] = [];
	const byIndex = new WeakMap<SessionEntryIndex, { entries: SessionEntry[]; sample: PassSample }>();
	const measured = new WeakMap<SessionEntry, number>();
	const manager = await openWithIndexObserver(file, (index, entry, insert) => {
		insert.call(index, entry);
		let state = byIndex.get(index);
		if (!state) {
			state = { entries: [], sample: { entryCount: 0, maxBodyBytes: 0, maxEntryBytes: 0 } };
			byIndex.set(index, state);
			passes.push(state.sample);
		}
		const { entries, sample } = state;
		entries.push(entry);
		sample.entryCount++;
		if (!isColdEntry(entry)) sample.maxEntryBytes = Math.max(sample.maxEntryBytes, serializedBytes(entry));
		let whole = 0;
		for (const retained of entries) {
			if (isColdEntry(retained)) continue;
			let bytes = measured.get(retained);
			if (bytes === undefined) {
				bytes = bodyBytes(retained);
				measured.set(retained, bytes);
			}
			whole += bytes;
		}
		sample.maxBodyBytes = Math.max(sample.maxBodyBytes, whole);
	});
	return { manager, passes };
}

function expectStreamBounds(manager: SessionManager, passes: readonly PassSample[], count: number): void {
	expect(loadPlan(manager)).toEqual({ entries: count, disagreements: 0, abandoned: false, stoppedAt: null });
	expect(passes).toHaveLength(3);
	const [scout, metadata, body] = passes;
	expect(scout!.entryCount).toBeLessThan(count);
	expect(scout!.maxBodyBytes).toBeLessThanOrEqual(16 * MIB + 3 * 64 * KIB);
	expect(metadata!.entryCount).toBe(count);
	expect(body!.entryCount).toBe(count);
	expect(body!.maxBodyBytes).toBeLessThanOrEqual(2 * 64 * KIB + 4 * KIB);
}

function persisted(entry: SessionEntry) {
	return coldEntryForPersistence(entry) ?? entry;
}

function expectSameBranchAndContext(actual: SessionManager, expected: SessionManager): void {
	expect(actual.getBranch().map(entry => entry.id)).toEqual(expected.getBranch().map(entry => entry.id));
	expect(actual.buildSessionContext()).toEqual(expected.buildSessionContext());
}

function expectSameTranscript(actual: SessionManager, expected: SessionManager): void {
	expectSameBranchAndContext(actual, expected);
	const entries = actual.getEntries();
	const expectedEntries = expected.getEntries();
	expect(entries).toHaveLength(expectedEntries.length);
	for (let index = 0; index < entries.length; index++) {
		expect(persisted(entries[index]!)).toEqual(expectedEntries[index]!);
	}
}

interface CollectionSample {
	collections: string[];
	usage: NodeJS.MemoryUsage;
}

const observeCollections = scopedObservation<CollectionSample>(current => {
	const collect = Bun.gc;
	const collectEden = jsc.edenGC;
	const memoryUsage = process.memoryUsage;
	const full = vi.spyOn(Bun, "gc").mockImplementation(force => {
		const sample = current();
		if (!sample) return collect(force);
		sample.collections.push(force === true ? "full" : "engine-chosen");
		return 0;
	});
	const eden = vi.spyOn(jsc, "edenGC").mockImplementation(() => {
		const sample = current();
		if (!sample) return collectEden();
		sample.collections.push("eden");
		return 0;
	});
	process.memoryUsage = Object.assign(() => current()?.usage ?? memoryUsage(), { rss: memoryUsage.rss });
	return () => {
		process.memoryUsage = memoryUsage;
		eden.mockRestore();
		full.mockRestore();
	};
});

async function countLoadCollections<T>(load: () => Promise<T>, coldStoreHeapUsed?: number) {
	const collections: string[] = [];
	const usage = { ...process.memoryUsage(), heapUsed: coldStoreHeapUsed ?? 1024 * MIB };
	try {
		const loaded = await observeCollections({ collections, usage }, async () => {
			if (coldStoreHeapUsed !== undefined) {
				// Give the existing store-wide pacer a known full-collection threshold before the load starts.
				paceCollection(Number.MAX_SAFE_INTEGER);
				expect(collections.at(-1)).toBe("full");
				collections.length = 0;
			}
			usage.heapUsed = 1024 * MIB;
			return load();
		});
		return { loaded, collections };
	} finally {
		// Return the store-wide pacer to a budget measured on the real heap.
		if (coldStoreHeapUsed !== undefined) paceCollection(Number.MAX_SAFE_INTEGER);
	}
}

it("inserts the metadata and body passes without growing their index link arrays", async () => {
	using dir = TempDir.createSync("@omp-cold-two-pass-");
	const file = await writeSession(dir.path(), lateCompaction());
	const passes = new Map<SessionEntryIndex, number>();
	const manager = await openWithIndexObserver(file, (index, entry, insert) => {
		const copies = vi.spyOn(Uint32Array.prototype, "set");
		try {
			insert.call(index, entry);
			passes.set(index, (passes.get(index) ?? 0) + copies.mock.calls.length);
		} finally {
			copies.mockRestore();
		}
	});
	try {
		expect(loadPlan(manager)).toEqual({ entries: 603, disagreements: 0, abandoned: false, stoppedAt: null });
		const [scout, metadata, body] = [...passes.values()];
		expect(passes.size).toBe(3);
		expect(scout).toBeGreaterThan(0);
		expect([metadata, body]).toEqual([0, 0]);
	} finally {
		await manager.close();
	}
});

it.each([
	[300, ["eden", "eden"]],
	[360, ["eden", "eden", "full"]],
])("paces a planned load on a large live heap with %i historical entries", async (count, expected) => {
	using dir = TempDir.createSync("@omp-load-collections-");
	const file = await writeSession(dir.path(), userChain("whole-", count, BODY));
	const { loaded: manager, collections } = await countLoadCollections(() => open(file));
	try {
		expect(loadPlan(manager)).toEqual({ entries: count, disagreements: 0, abandoned: false, stoppedAt: null });
		expect(collections).toEqual(expected);
	} finally {
		await manager.close();
	}
});

it("makes no forced collection for a streamed load that stays below the plan gate", async () => {
	using dir = TempDir.createSync("@omp-stream-collections-");
	const file = await writeSession(dir.path(), userChain("whole-", 136, BODY));
	const { loaded: manager, collections } = await countLoadCollections(() => open(file));
	try {
		expect(loadPlan(manager)).toBeNull();
		expect(collections).toEqual([]);
	} finally {
		await manager.close();
	}
});

it("adds no forced collection when frequent compactions keep the scout below its gate", async () => {
	using dir = TempDir.createSync("@omp-compact-collections-");
	const entries: SessionEntry[] = [];
	let parentId: string | null = null;
	for (let group = 0; group < 5; group++) {
		const messages = userChain(`block-${group}-`, 80, BODY, parentId);
		const kept = messages[79]!;
		const cut = compaction(`compact-${group}`, kept.id, kept.id);
		entries.push(...messages, cut);
		parentId = cut.id;
	}
	const file = await writeSession(dir.path(), entries);
	const { loaded: manager, collections } = await countLoadCollections(() => open(file), 1024 * MIB);
	try {
		expect(loadPlan(manager)).toBeNull();
		expect(manager.coldStoreStats().coldEntries).toBeGreaterThan(300);
		expect(collections).toContain("eden");
		expect(collections).not.toContain("full");
	} finally {
		await manager.close();
	}
});

it("bounds whole bodies during a streamed load with one late compaction", async () => {
	using dir = TempDir.createSync("@omp-cold-two-pass-");
	const entries = lateCompaction();
	const file = await writeSession(dir.path(), entries);
	const { manager, passes } = await openWithSamples(file);
	try {
		expectStreamBounds(manager, passes, entries.length);
	} finally {
		await manager.close();
	}
});

it("plans when repeated compactions keep the same first entry", async () => {
	using dir = TempDir.createSync("@omp-cold-two-pass-");
	const entries = repeatedCompactions();
	const file = await writeSession(dir.path(), entries);
	const { manager, passes } = await openWithSamples(file);
	try {
		expectStreamBounds(manager, passes, entries.length);
		const expected = await open(file, false);
		try {
			expectSameTranscript(manager, expected);
		} finally {
			await expected.close();
		}
	} finally {
		await manager.close();
	}
});

function entryOf(manager: SessionManager, id: string): SessionEntry {
	const entry = manager.getEntry(id);
	if (!entry) throw new Error(`Expected entry ${id}`);
	return entry;
}

function coldButWhole(manager: SessionManager): string[] {
	const entries = manager.getEntries();
	const boundary = coldEntryPolicy.coldBoundary(entries, manager.getBranchView(), undefined);
	return entries
		.filter((entry, index) => !coldEntryPolicy.belongsCold(boundary, index) && isColdEntry(entry))
		.map(entry => entry.id);
}

function wholeButCold(manager: SessionManager): string[] {
	const entries = manager.getEntries();
	const boundary = coldEntryPolicy.coldBoundary(entries, manager.getBranchView(), undefined);
	return entries
		.filter((entry, index) => coldEntryPolicy.belongsCold(boundary, index) && !isColdEntry(entry))
		.map(entry => entry.id);
}

const activePlanRewrite = new AsyncLocalStorage<symbol>();
const planRewrites = new Map<symbol, () => void>();
let restorePlanRewriteSpy: (() => void) | undefined;

async function openAfterPlan(file: string, change: () => void) {
	const owner = Symbol();
	let changed = false;
	if (planRewrites.size === 0) {
		const readColdRules = coldEntryPolicy.coldRules;
		const spy = vi.spyOn(coldEntryPolicy, "coldRules").mockImplementation((...args) => {
			const rules = readColdRules(...args);
			const active = activePlanRewrite.getStore();
			if (active !== undefined) planRewrites.get(active)?.();
			return rules;
		});
		restorePlanRewriteSpy = () => spy.mockRestore();
	}
	planRewrites.set(owner, () => {
		if (changed) return;
		changed = true;
		change();
	});
	try {
		const manager = await activePlanRewrite.run(owner, () => open(file));
		return { manager, changed };
	} finally {
		planRewrites.delete(owner);
		if (planRewrites.size === 0) {
			restorePlanRewriteSpy?.();
			restorePlanRewriteSpy = undefined;
		}
	}
}

function appendRecords(file: string, records: readonly SessionEntry[]): void {
	fs.appendFileSync(file, records.map(record => `${JSON.stringify(record)}\n`).join(""));
}

async function expectColdOffContext(manager: SessionManager, file: string): Promise<void> {
	const reference = await open(file, false);
	try {
		expectSameBranchAndContext(manager, reference);
	} finally {
		await reference.close();
	}
}

it("preserves the late-compacted transcript and context with no hydration", async () => {
	using dir = TempDir.createSync("@omp-cold-two-pass-");
	const entries = lateCompaction();
	const file = await writeSession(dir.path(), entries);
	const manager = await open(file);
	try {
		const stats = manager.coldStoreStats();
		expect(stats.coldEntries).toBe(599);
		expect(stats.hydrations).toBe(0);
		const reference = await open(file, false);
		try {
			expectSameTranscript(manager, reference);
		} finally {
			await reference.close();
		}
		expect(loadPlan(manager)).toEqual({
			entries: entries.length,
			disagreements: 0,
			abandoned: false,
			stoppedAt: null,
		});
	} finally {
		await manager.close();
	}
});

it("plans a remote compaction that keeps entries after its replay point", async () => {
	using dir = TempDir.createSync("@omp-cold-two-pass-");
	const entries = [
		...userChain("u", 600, BODY),
		{ ...compaction("compact", "u599", ""), providerReplayThroughEntryId: "u499" },
		user("tail-1", "compact"),
		user("tail-2", "tail-1"),
	];
	const file = await writeSession(dir.path(), entries);
	const manager = await open(file);
	try {
		const { coldEntries, hydrations } = manager.coldStoreStats();
		expect({ coldEntries, hydrations, plan: loadPlan(manager) }).toEqual({
			coldEntries: 500,
			hydrations: 0,
			plan: { entries: entries.length, disagreements: 0, abandoned: false, stoppedAt: null },
		});
		await expectColdOffContext(manager, file);
	} finally {
		await manager.close();
	}
});

it("hydrates a short branch selected after single-pass cooling", async () => {
	using dir = TempDir.createSync("@omp-cold-two-pass-");
	const file = await writeSession(dir.path(), [
		...userChain("u", 1000, "x".repeat(9 * KIB)),
		compaction("compact", "u999", "u500"),
		user("short-branch", "u100"),
	]);
	const { manager, passes } = await openWithSamples(file);
	try {
		expect(passes).toHaveLength(1);
		expect(passes[0]!.entryCount).toBe(1002);
		expect(loadPlan(manager) ?? null).toBeNull();
		expect(manager.coldStoreStats().hydrations).toBe(101);
		expect(coldButWhole(manager)).toEqual([]);
		await expectColdOffContext(manager, file);
	} finally {
		await manager.close();
	}
});

it("hydrates a short branch appended after the plan is made", async () => {
	using dir = TempDir.createSync("@omp-cold-two-pass-");
	const entries = lateCompaction();
	const file = await writeSession(dir.path(), entries);
	const { manager, changed } = await openAfterPlan(file, () => appendRecords(file, [user("short-branch", "u100")]));
	try {
		const plan = loadPlan(manager);
		expect(plan).toMatchObject({ entries: entries.length, abandoned: false, stoppedAt: entries.length });
		expect(changed).toBe(true);
		expect(plan!.disagreements).toBeGreaterThanOrEqual(101);
		expect(manager.coldStoreStats().hydrations).toBe(101);
		expect(coldButWhole(manager)).toEqual([]);
		await expectColdOffContext(manager, file);
	} finally {
		await manager.close();
	}
});

it("paces hydration after a stale plan using the live heap of the current load", async () => {
	using dir = TempDir.createSync("@omp-replan-collections-");
	const file = await writeSession(dir.path(), lateCompaction());
	const { loaded, collections } = await countLoadCollections(
		() => openAfterPlan(file, () => appendRecords(file, [user("short-branch", "u399")])),
		32 * MIB,
	);
	try {
		expect(loaded.changed).toBe(true);
		expect(loaded.manager.coldStoreStats().hydrations).toBe(400);
		expect(collections).toContain("eden");
		expect(collections).not.toContain("full");
	} finally {
		await loaded.manager.close();
	}
});

it("stores only the off-branch sibling in a large uncompacted journal", async () => {
	using dir = TempDir.createSync("@omp-cold-two-pass-");
	const entries = userChain("u", 600, BODY);
	const file = await writeSession(dir.path(), [
		...entries.slice(0, 1),
		user("sibling", "u0", `sibling ${BODY}`),
		...entries.slice(1),
	]);
	const manager = await open(file);
	try {
		const stats = manager.coldStoreStats();
		expect(stats.coldEntries).toBe(1);
		expect(stats.hydrations).toBe(0);
		expect(stats.storeBytes).toBeGreaterThan(0);
		expect(stats.storeBytes).toBeLessThanOrEqual(70_000);
		expect(isColdEntry(entryOf(manager, "sibling"))).toBe(true);
		expect(loadPlan(manager)).toMatchObject({ disagreements: 0, abandoned: false });
	} finally {
		await manager.close();
	}
});

function todoResult(id: string, parentId: string, body: string, task = id): SessionMessageEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: TIMESTAMP,
		message: {
			role: "toolResult",
			toolName: "todo",
			toolCallId: `${id}-call`,
			content: [{ type: "text", text: body }],
			details: { op: "replace", phases: [{ name: "Work", tasks: [{ content: task, status: "pending" }] }] },
			isError: false,
			timestamp: 2,
		},
	};
}

it("indexes small metadata shells for large feature records", async () => {
	using dir = TempDir.createSync("@omp-cold-two-pass-");
	const entries: SessionEntry[] = [];
	const newest: string[] = [];
	let parentId = "root";
	entries.push(user(parentId, null, BODY));
	const large = "y".repeat(MIB);
	for (let index = 0; index < 20; index++) {
		const todo = `todo-${index}`;
		const mode = `mode-${index}`;
		const notes = `notes-${index}`;
		const init = `init-${index}`;
		entries.push(
			todoResult(todo, parentId, large),
			{ type: "mode_change", id: mode, parentId: todo, timestamp: TIMESTAMP, mode: "plan", data: { plan: large } },
			{
				type: "custom",
				id: notes,
				parentId: mode,
				timestamp: TIMESTAMP,
				customType: CONTEXT_NOTES_ENTRY_TYPE,
				data: { version: 1, text: `${notes} ${"n".repeat(MAX_CONTEXT_NOTES_BYTES - 32)}` },
			},
			{
				type: "session_init",
				id: init,
				parentId: notes,
				timestamp: TIMESTAMP,
				systemPrompt: [large],
				task: init,
				tools: [],
			},
		);
		parentId = init;
		if (index === 19) newest.push(todo, mode, notes, init);
	}
	const kept = user("kept", parentId, BODY);
	entries.push(kept, compaction("compact", kept.id, kept.id), user("tail", "compact"));
	const file = await writeSession(dir.path(), entries);
	const hydrated = new Set<object>();
	const { manager, passes } = await observeHydration(
		entry => hydrated.add(entry),
		() => openWithSamples(file),
	);
	try {
		expect(loadPlan(manager)).toMatchObject({ entries: entries.length, disagreements: 0 });
		expect(passes).toHaveLength(3);
		expect(passes[1]!.entryCount).toBe(entries.length);
		expect(passes[1]!.maxEntryBytes).toBeLessThanOrEqual(KIB);
		for (const seeded of entries.slice(1, -3)) {
			const loaded = entryOf(manager, seeded.id);
			const isNewest = newest.includes(seeded.id);
			expect({ id: seeded.id, cold: isColdEntry(loaded) }).toEqual({ id: seeded.id, cold: !isNewest });
			if (isNewest) expect(hydrated.has(loaded)).toBe(false);
		}
		await expectColdOffContext(manager, file);
	} finally {
		await manager.close();
	}
});

function featureEntries(prefix: string, parentId: string): SessionEntry[] {
	const todo = `${prefix}-todo`;
	const mode = `${prefix}-mode`;
	const init = `${prefix}-init`;
	const hud = `${prefix}-hud`;
	const extension = `${prefix}-extension`;
	const ttsr = `${prefix}-ttsr`;
	const model = `${prefix}-model`;
	const task = `${todo} ${BODY}`;
	return [
		todoResult(todo, parentId, task, task),
		{
			type: "mode_change",
			id: mode,
			parentId: todo,
			timestamp: TIMESTAMP,
			mode: "plan",
			data: { approvedPlanFilePath: `${prefix}-plan.md`, plan: BODY },
		},
		{
			type: "session_init",
			id: init,
			parentId: mode,
			timestamp: TIMESTAMP,
			systemPrompt: [BODY],
			task: init,
			tools: ["todo"],
		},
		{
			type: "custom",
			id: hud,
			parentId: init,
			timestamp: TIMESTAMP,
			customType: TODO_HUD_STATE_CUSTOM_TYPE,
			data: {
				sourceEntryId: todo,
				fingerprint: JSON.stringify([{ name: "Work", tasks: [{ content: task, status: "pending" }] }]),
				visibility: "dismissed",
			},
		},
		{
			type: "custom",
			id: extension,
			parentId: hud,
			timestamp: TIMESTAMP,
			customType: "test.extension",
			data: { state: `${prefix} ${BODY}` },
		},
		{
			type: "ttsr_injection",
			id: ttsr,
			parentId: extension,
			timestamp: TIMESTAMP,
			injectedRules: [`${prefix}-rule`],
		},
		{ type: "model_change", id: model, parentId: ttsr, timestamp: TIMESTAMP, model: `anthropic/${prefix}-model` },
		{
			type: "thinking_level_change",
			id: `${prefix}-thinking`,
			parentId: model,
			timestamp: TIMESTAMP,
			thinkingLevel: "high",
		},
	];
}

async function expectFeatureState(
	manager: SessionManager,
	file: string,
	prefix: string,
	features: readonly SessionEntry[],
): Promise<void> {
	const reference = await open(file, false);
	try {
		const context = manager.buildSessionContext();
		expect(context).toEqual(reference.buildSessionContext());
		expect(context).toMatchObject({
			thinkingLevel: "high",
			models: { default: `anthropic/${prefix}-model` },
			mode: "plan",
			modeData: { approvedPlanFilePath: `${prefix}-plan.md` },
		});
		expect(context.injectedTtsrRules).toContain(`${prefix}-rule`);
		const branch = manager.getBranch();
		expect(getTodoHudVisibility(branch, getLatestTodoPhasesFromEntries(branch))).toBe("dismissed");
		for (const entry of features) {
			const loaded = entryOf(manager, entry.id);
			expect({ id: entry.id, cold: isColdEntry(loaded) }).toEqual({ id: entry.id, cold: false });
			expect(loaded).toEqual(entryOf(reference, entry.id));
		}
	} finally {
		await reference.close();
	}
}

it("preserves feature state before the kept turn", async () => {
	using dir = TempDir.createSync("@omp-cold-two-pass-");
	const features = featureEntries("saved", "old259");
	const file = await writeSession(dir.path(), [
		...userChain("old", 260, BODY),
		...features,
		user("kept", features.at(-1)!.id, BODY),
		compaction("compact", "kept", "kept"),
		user("tail", "compact"),
	]);
	const manager = await open(file);
	try {
		await expectFeatureState(manager, file, "saved", features);
	} finally {
		await manager.close();
	}
});

it("hydrates feature bodies on the short branch selected after planning", async () => {
	using dir = TempDir.createSync("@omp-cold-two-pass-");
	const short = featureEntries("short", "root");
	const long = featureEntries("long", "old259");
	const entries = [
		user("root", null, BODY),
		...short,
		...userChain("old", 260, BODY, short.at(-1)!.id),
		...long,
		user("kept", long.at(-1)!.id, BODY),
		compaction("compact", "kept", "kept"),
		user("tail", "compact"),
	];
	const file = await writeSession(dir.path(), entries);
	const hydrated: object[] = [];
	const { manager, changed } = await observeHydration(
		entry => hydrated.push(entry),
		() => openAfterPlan(file, () => appendRecords(file, [user("short-leaf", short.at(-1)!.id)])),
	);
	try {
		expect(loadPlan(manager)).toMatchObject({ entries: entries.length, abandoned: false, stoppedAt: entries.length });
		expect(changed).toBe(true);
		expect(coldButWhole(manager)).toEqual([]);
		const coldShortIds = ["root", "short-todo", "short-mode", "short-init", "short-hud"];
		for (const id of coldShortIds) expect(hydrated).toContain(entryOf(manager, id));
		expect(manager.coldStoreStats().hydrations).toBeGreaterThanOrEqual(coldShortIds.length);
		await expectFeatureState(manager, file, "short", short);
	} finally {
		await manager.close();
	}
});

it("abandons the plan when the entire journal is rewritten between passes", async () => {
	using dir = TempDir.createSync("@omp-cold-two-pass-");
	const file = await writeSession(dir.path(), lateCompaction());
	const replacement = journalText(dir.path(), userChain("replacement-", 150, BODY));
	const { manager, changed } = await openAfterPlan(file, () => fs.writeFileSync(file, replacement));
	try {
		expect(loadPlan(manager)).toMatchObject({ abandoned: true, stoppedAt: 0 });
		expect(changed).toBe(true);
		expect(manager.getBranch().at(-1)?.id).toBe("replacement-149");
		await expectColdOffContext(manager, file);
	} finally {
		await manager.close();
	}
});

it("releases excess link storage when a planned body pass reads a much shorter journal", async () => {
	using dir = TempDir.createSync("@omp-cold-two-pass-");
	const file = await writeSession(dir.path(), lateCompaction());
	const replacement = journalText(dir.path(), userChain("replacement-", 150, BODY));
	let copiedLinks = 0;
	const { manager, changed } = await observeLinkSlices(
		(start, end) => {
			if (start === 0 && end === 150) copiedLinks++;
		},
		() => openAfterPlan(file, () => fs.writeFileSync(file, replacement)),
	);
	try {
		expect(changed).toBe(true);
		expect(loadPlan(manager)).toMatchObject({ abandoned: true, stoppedAt: 0 });
		expect(manager.getBranch().at(-1)?.id).toBe("replacement-149");
		expect(copiedLinks).toBe(2);
	} finally {
		await manager.close();
	}
});

for (const { field, position, update } of [
	{ field: "firstKeptEntryId", position: 600, update: { firstKeptEntryId: "u400" } },
	{ field: "parentId", position: 602, update: { parentId: "u100" } },
	{ field: "activeLeafId", position: 602, update: { activeLeafId: "u100" } },
]) {
	it(`abandons the plan after a same-id rewrite of ${field}`, async () => {
		using dir = TempDir.createSync("@omp-cold-two-pass-");
		const entries = lateCompaction();
		const file = await writeSession(dir.path(), entries);
		const revised = entries.map((entry, index) => (index === position ? { ...entry, ...update } : entry));
		const replacement = journalText(dir.path(), revised);
		const { manager, changed } = await openAfterPlan(file, () => fs.writeFileSync(file, replacement));
		try {
			expect(loadPlan(manager)).toMatchObject({ entries: entries.length, abandoned: true, stoppedAt: position });
			expect(changed).toBe(true);
			expect(coldButWhole(manager)).toEqual([]);
			expect(wholeButCold(manager)).toEqual([]);
			await expectColdOffContext(manager, file);
		} finally {
			await manager.close();
		}
	});
}

it("cools a large appended suffix at its own compaction and counts the stale plan positions", async () => {
	using dir = TempDir.createSync("@omp-cold-two-pass-");
	const entries = lateCompaction();
	const file = await writeSession(dir.path(), entries);
	const appended = userChain("appended-", 300, BODY, "tail-2");
	const suffix = [
		...appended,
		compaction("append-cut", "appended-299", "appended-299"),
		user("append-tail", "append-cut"),
	];
	let sample: { wholeBytes: number; coldAppended: string[] } | undefined;
	const { manager, changed } = await observeColdBoundary(
		loaded => {
			sample = {
				wholeBytes: loaded.reduce((sum, entry) => sum + bodyBytes(entry), 0),
				coldAppended: loaded
					.filter(entry => entry.id.startsWith("appended-") && isColdEntry(entry))
					.map(entry => entry.id),
			};
		},
		() => openAfterPlan(file, () => appendRecords(file, suffix)),
	);
	try {
		const plan = loadPlan(manager);
		expect(plan).toMatchObject({ entries: entries.length, abandoned: false, stoppedAt: entries.length });
		expect(changed).toBe(true);
		expect(plan!.disagreements).toBe(4);
		expect(sample?.coldAppended).toEqual(appended.slice(0, -1).map(entry => entry.id));
		const keptBytes = entries.slice(599).reduce((sum, entry) => sum + bodyBytes(entry), 0);
		expect(sample?.wholeBytes).toBeLessThanOrEqual(keptBytes + 2 * 64 * KIB + 4 * KIB);
		await expectColdOffContext(manager, file);
	} finally {
		await manager.close();
	}
});

function legacyV1(firstKeptEntryIndex: number, messages = 600, body = BODY): object[] {
	return [
		...Array.from({ length: messages }, (_, index) => ({
			type: "message",
			timestamp: TIMESTAMP,
			message: { role: "user", content: `u${index} ${body}`, timestamp: 1 },
		})),
		{ type: "compaction", timestamp: TIMESTAMP, summary: "old summary", tokensBefore: 1000, firstKeptEntryIndex },
		{ type: "message", timestamp: TIMESTAMP, message: { role: "user", content: "tail-1", timestamp: 1 } },
		{ type: "message", timestamp: TIMESTAMP, message: { role: "user", content: "tail-2", timestamp: 1 } },
	];
}

function coldPositions(manager: SessionManager): number[] {
	return manager.getEntries().flatMap((entry, index) => (isColdEntry(entry) ? [index] : []));
}

function expectLegacyBodies(manager: SessionManager, reference: SessionManager): void {
	const actual = manager.getEntries();
	const expected = reference.getEntries();
	expect(actual).toHaveLength(expected.length);
	for (let index = 0; index < actual.length; index++) {
		const stored = persisted(actual[index]!);
		if (stored.type === "session") throw new Error("Expected a migrated session entry");
		const { id: _id, parentId: _parentId, ...entry } = stored;
		const { id: _refId, parentId: _refParentId, ...ref } = expected[index]!;
		if (entry.type === "compaction" && ref.type === "compaction") {
			const { firstKeptEntryId: _keep, ...body } = entry;
			const { firstKeptEntryId: _refKeep, ...refBody } = ref;
			expect(body).toEqual(refBody);
		} else {
			expect(entry).toEqual(ref);
		}
	}
}

it("uses record positions across independently migrated version-1 opens", async () => {
	using dir = TempDir.createSync("@omp-cold-two-pass-");
	// Cross the 16 MiB plan gate on message bodies alone before reading the compaction.
	const messages = 32;
	const entries = legacyV1(messages, messages, BODY.repeat(8));
	const expectedPlan: LoadPlan = {
		entries: entries.length,
		disagreements: 0,
		abandoned: false,
		stoppedAt: null,
	};
	const file = await writeSession(dir.path(), entries, 1);
	const first = await open(file);
	try {
		expect(loadPlan(first)).toEqual(expectedPlan);
		const second = await open(file);
		try {
			expect(loadPlan(second)).toEqual(expectedPlan);
			const reference = await open(file, false);
			try {
				expect(first.getEntries()[0]!.id).not.toBe(second.getEntries()[0]!.id);
				for (const manager of [first, second]) {
					expect(coldPositions(manager)).toEqual(Array.from({ length: messages - 1 }, (_, index) => index));
					expectLegacyBodies(manager, reference);
				}
			} finally {
				await reference.close();
			}
		} finally {
			await second.close();
		}
	} finally {
		await first.close();
	}
});

it("abandons the plan when only the version-1 kept file index changes", async () => {
	using dir = TempDir.createSync("@omp-cold-two-pass-");
	const original = legacyV1(600);
	const file = await writeSession(dir.path(), original, 1);
	const replacement = journalText(dir.path(), legacyV1(300), 1);
	const { manager, changed } = await openAfterPlan(file, () => fs.writeFileSync(file, replacement));
	try {
		expect(loadPlan(manager)).toMatchObject({ entries: original.length, abandoned: true, stoppedAt: 600 });
		expect(changed).toBe(true);
		const reference = await open(file, false);
		try {
			const entries = reference.getEntries();
			const cut = entries[600];
			if (cut?.type !== "compaction") throw new Error("Expected the rewritten compaction");
			const keptPosition = entries.findIndex(entry => entry.id === cut.firstKeptEntryId);
			expect(keptPosition).toBe(299);
			expect(coldPositions(manager)).toEqual(Array.from({ length: keptPosition }, (_, index) => index));
			expectLegacyBodies(manager, reference);
		} finally {
			await reference.close();
		}
	} finally {
		await manager.close();
	}
});

it("abandons the plan at the first record when the header changes the migration", async () => {
	using dir = TempDir.createSync("@omp-cold-two-pass-");
	const entries = [
		{
			...user("u0", null),
			message: { role: "hookMessage", customType: "test.hook", content: BODY, display: true, timestamp: 1 },
		},
		...lateCompaction().slice(1),
	];
	const file = await writeSession(dir.path(), entries, 2);
	const replacement = journalText(dir.path(), entries, 3);
	const { manager, changed } = await openAfterPlan(file, () => fs.writeFileSync(file, replacement));
	try {
		expect(loadPlan(manager)).toMatchObject({ entries: entries.length, abandoned: true, stoppedAt: 0 });
		expect(changed).toBe(true);
		const hook = persisted(entryOf(manager, "u0"));
		expect(hook).toMatchObject({ type: "message", message: { role: "hookMessage" } });
		const reference = await open(file, false);
		try {
			expectSameTranscript(manager, reference);
		} finally {
			await reference.close();
		}
	} finally {
		await manager.close();
	}
});

function assistant(id: string, parentId: string, remote = false): SessionMessageEntry {
	const message: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text: `${id} ${BODY}` }],
		api: remote ? "openai-responses" : "anthropic-messages",
		provider: remote ? "openai" : "anthropic",
		model: remote ? "gpt-5.4" : "claude-sonnet-4-5",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 2,
	};
	return { type: "message", id, parentId, timestamp: TIMESTAMP, message };
}

function customMessage(id: string, parentId: string, customType: string, details?: object): SessionEntry {
	return {
		type: "custom_message",
		id,
		parentId,
		timestamp: TIMESTAMP,
		customType,
		content: `${id} ${BODY}`,
		display: true,
		attribution: customType === "skill-prompt" ? "user" : "agent",
		details,
	};
}

const ROLLOVER_DETAILS = { kind: "experimental-context-rollover" };

const boundaryJournals: { name: string; expectedWhole?: string; build: () => object[] }[] = [
	{
		name: "two to-do snapshots",
		expectedWhole: "todo-2",
		build: () => [
			user("request", "old-body", BODY),
			todoResult("todo-1", "request", BODY),
			todoResult("todo-2", "todo-1", BODY),
			assistant("kept", "todo-2"),
			compaction("compact", "kept", "kept"),
			assistant("tail", "compact"),
		],
	},
	{
		name: "local and remote compactions",
		expectedWhole: "remote-kept",
		build: () => [
			assistant("first", "old-body", true),
			user("local-kept", "first", BODY),
			compaction("local", "local-kept", "local-kept"),
			assistant("remote-kept", "local", true),
			{
				...compaction("remote", "remote-kept", "remote-kept"),
				method: "remote",
				preserveData: {
					openaiRemoteCompaction: {
						provider: "openai",
						replacementHistory: [
							{ type: "message", role: "user", content: [{ type: "input_text", text: "retained request" }] },
						],
					},
				},
			},
			user("tail", "remote"),
		],
	},
	{
		name: "a small extension note",
		build: () => [
			{ ...customMessage("note", "old-body", "test.note"), display: false, content: "short note" },
			assistant("kept", "note"),
			compaction("compact", "kept", "kept"),
			assistant("tail", "compact"),
		],
	},
	{
		name: "a rollover with a user request",
		expectedWhole: "request",
		build: () => [
			user("request", "old-body", BODY),
			assistant("older-reply", "request"),
			assistant("kept", "older-reply"),
			{ ...compaction("compact", "kept", "kept"), details: ROLLOVER_DETAILS },
			assistant("tail", "compact"),
		],
	},
	{
		name: "a rollover with steering messages",
		expectedWhole: "request",
		build: () => [
			user("request", "old-body", BODY),
			assistant("older-reply", "request"),
			{
				...user("steer-1", "older-reply"),
				message: { role: "user", content: "leave the tests out", timestamp: 1, steering: true },
			},
			assistant("next-reply", "steer-1"),
			{
				...user("steer-2", "next-reply"),
				message: { role: "user", content: "and the docs", timestamp: 1, steering: true },
			},
			assistant("kept", "steer-2"),
			{ ...compaction("compact", "kept", "kept"), details: ROLLOVER_DETAILS },
			assistant("tail", "compact"),
		],
	},
	{
		name: "a rollover with parent and peer messages",
		expectedWhole: "parent",
		build: () => [
			customMessage("parent", "old-body", "irc:incoming", { fromParent: true }),
			customMessage("peer", "parent", "irc:incoming", { from: "peer" }),
			customMessage("job", "peer", "async-result", { output: BODY }),
			assistant("kept", "job"),
			{ ...compaction("compact", "kept", "kept"), details: ROLLOVER_DETAILS },
			assistant("tail", "compact"),
		],
	},
	...([false, true] as const).map(withPatch => ({
		name: `a rollover with a skill request${withPatch ? " and an entry patch" : ""}`,
		expectedWhole: "skill",
		build: () => [
			user("request", "old-body", BODY),
			todoResult("todo", "request", BODY),
			customMessage("skill", "todo", "skill-prompt"),
			assistant("kept", "skill"),
			{ ...compaction("compact", "kept", "kept"), details: ROLLOVER_DETAILS },
			assistant("tail", "compact"),
			...(withPatch
				? [
						{
							type: "custom",
							id: "patch",
							parentId: "tail",
							timestamp: TIMESTAMP,
							customType: "entry_patch",
							data: { patches: [{ entryId: "skill", entry: { content: `updated skill ${BODY}` } }] },
						},
					]
				: []),
		],
	})),
	{
		name: "unknown entry types and extension state",
		expectedWhole: "unknown",
		build: () => [
			{ type: "from_a_newer_build", id: "unknown", parentId: "old-body", timestamp: TIMESTAMP, text: BODY },
			{ type: "model_preset", id: "preset", parentId: "unknown", timestamp: TIMESTAMP, preset: BODY },
			{
				type: "custom",
				id: "extension",
				parentId: "preset",
				timestamp: TIMESTAMP,
				customType: "test.extension",
				data: { state: BODY },
			},
			{
				type: "custom",
				id: "delta",
				parentId: "extension",
				timestamp: TIMESTAMP,
				customType: "shake-delta-v1",
				data: { at: 1, ops: [], note: BODY },
			},
			assistant("kept", "delta"),
			compaction("compact", "kept", "kept"),
			assistant("tail", "compact"),
		],
	},
	{
		name: "an off-path turn without compaction",
		expectedWhole: "tail",
		build: () => [assistant("side", "old-body"), assistant("tail", "old-body")],
	},
];

for (const { name, expectedWhole, build } of boundaryJournals) {
	it(`matches the final boundary for ${name}`, async () => {
		using dir = TempDir.createSync("@omp-cold-two-pass-");
		const entries = [user("old-body", null, "p".repeat(16 * MIB + KIB)), ...build()];
		const file = await writeSession(dir.path(), entries);
		const manager = await open(file);
		try {
			expect(loadPlan(manager)).toEqual({
				entries: entries.length,
				disagreements: 0,
				abandoned: false,
				stoppedAt: null,
			});
			if (expectedWhole) expect(isColdEntry(entryOf(manager, expectedWhole))).toBe(false);
		} finally {
			await manager.close();
		}
	});
}

it("keeps the load diagnosis with a cloned transcript", async () => {
	using dir = TempDir.createSync("@omp-cold-two-pass-");
	const file = await writeSession(dir.path(), lateCompaction());
	const manager = await open(file);
	try {
		const plan = manager.coldStoreStats().loadPlan;
		expect(plan).not.toBeNull();
		const clone = manager.cloneCurrentSession({ persist: false });
		try {
			expect(clone.coldStoreStats().loadPlan).toEqual(plan);
		} finally {
			await clone.close();
		}
	} finally {
		await manager.close();
	}
});
