import { afterEach, expect, it, setSystemTime, spyOn } from "bun:test";
import {
	bindPreparedExtensions,
	ExtensionRuntime,
	importExtensionModule,
	loadExtensionFromFactory,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import {
	registerCarryRule,
	type CarryRuleOptions,
	type CarryRuleSpec,
} from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { sessionFactsReducer } from "@oh-my-pi/pi-coding-agent/session/open-facts";
import {
	buildResumeRecord,
	buildResumeRecordCandidate,
	readResumeRecord,
} from "@oh-my-pi/pi-coding-agent/session/resume-record";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as registry from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import type { SessionReducer } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { recordTail } from "./reducer-readers";
import { branchTimeReducer } from "./session-reducers-extension";

const NOW = Date.parse("2026-12-01T00:00:00Z");
const HOUR = 3_600_000;
afterEach(() => setSystemTime());

function compact(session: SessionManager, content: string): CompactionEntry {
	const keep = session.appendMessage({ role: "user", content, timestamp: Date.now() });
	return session.getEntry(session.appendCompaction(content, undefined, keep, 100)) as CompactionEntry;
}

it("a rollback refuses a future composition base instead of folding an incomplete tail from init", () => {
	setSystemTime(NOW);
	const session = SessionManager.inMemory();
	session.appendCustomEntry("model-cooldown", { route: "anthropic/a", untilMs: NOW + 50 * HOUR });
	setSystemTime(NOW + 100 * HOUR);
	const first = compact(session, "expired at the first build");
	setSystemTime(NOW + 10 * HOUR);
	const second = compact(session, "live at the second build");
	const all = session.getEntries();
	const beforeSecond = all.slice(
		all.findIndex(entry => entry.id === first.resume!.cutEntryId),
		all.indexOf(second),
	);
	const ids = new Set(beforeSecond.map(entry => entry.id));
	const source = {
		sessionId: session.getSessionId(),
		entries: beforeSecond,
		path: session.getBranch(second.parentId!).filter(entry => ids.has(entry.id)),
		compaction: second,
		copy: structuredClone,
		now: Date.now(),
		holdsEveryEntry: false,
	};
	expect(() => buildResumeRecordCandidate(source)).toThrow(SessionHistoryNotLoadedError);
	expect(() => buildResumeRecord(source)).toThrow(SessionHistoryNotLoadedError);
	const withoutCut = beforeSecond.slice(1);
	const withoutCutIds = new Set(withoutCut.map(entry => entry.id));
	expect(() =>
		buildResumeRecord({
			...source,
			entries: withoutCut,
			path: source.path.filter(entry => withoutCutIds.has(entry.id)),
			now: NOW + 100 * HOUR,
		}),
	).toThrow(SessionHistoryNotLoadedError);
	const { tail, tailPath } = recordTail(session, first.id);
	expect(() =>
		registry.readSessionReducer(
			sessionFactsReducer,
			tail,
			tailPath.filter(entry => entry.id !== second.id),
			Date.now(),
			undefined,
			session.getSessionId(),
		),
	).toThrow(SessionHistoryNotLoadedError);
	expect(session.readReducer(sessionFactsReducer).cooldowns.map(item => item.data.route)).toEqual(["anthropic/a"]);
});

it("a warmed partial read fences after settings change while the manager refolds complete history", () => {
	setSystemTime(NOW);
	let limit = 1;
	const kind = "review.warm-settings";
	const reducer: SessionReducer<{ values: number[] }, number[]> = {
		id: kind,
		version: 1,
		scope: "path",
		retains: "the newest limit values",
		init: () => ({ values: [] }),
		step(state, entry) {
			if (
				entry.type === "custom" &&
				entry.customType === kind &&
				isRecord(entry.data) &&
				typeof entry.data.n === "number"
			)
				state.values.push(entry.data.n);
		},
		bound: state => ({ values: state.values.slice(-limit) }),
		read: state => state.values.slice(-limit),
		validate: (state): state is { values: number[] } => isRecord(state) && Array.isArray(state.values),
	};
	registry.registerSessionReducer(reducer, { settings: () => ({ limit }) });
	const session = SessionManager.inMemory();
	for (const n of [1, 2, 3]) session.appendCustomEntry(kind, { n });
	const cut = compact(session, "kept");
	const { tail, tailPath } = recordTail(session, cut.id);
	const reads = new registry.SessionReducerReads();
	const readPartial = () =>
		reads.read(reducer, tail, tailPath, "same revision", NOW, undefined, false, () => true, session.getSessionId());
	expect(readPartial()).toEqual([3]);
	expect(session.readReducer(reducer)).toEqual([3]);
	limit = 2;
	expect(readPartial).toThrow(SessionHistoryNotLoadedError);
	expect(session.readReducer(reducer)).toEqual([2, 3]);
});

it("a reducer collision names both extensions, preserves its owner, and permits that prepared owner to rebind", async () => {
	using dir = TempDir.createSync("@review-owner-");
	const kind = "review.extension-owner";
	const source = `export default api => {
		api.registerSessionReducer({
			id: ${JSON.stringify(kind)}, version: 1, scope: "path", retains: "the sum of values",
			init: () => ({ sum: 0 }),
			step(state, entry) { if (entry.type === "custom" && entry.customType === ${JSON.stringify(kind)}) state.sum += entry.data.n; },
			read: state => state.sum,
			validate: state => state !== null && typeof state === "object" && typeof state.sum === "number"
		});
	};`;
	const firstPath = dir.join("first.ts");
	const secondPath = dir.join("second.ts");
	await Bun.write(firstPath, source);
	await Bun.write(secondPath, source);
	const first = await importExtensionModule(firstPath, dir.path());
	const second = await importExtensionModule(secondPath, dir.path());
	const registration = spyOn(registry, "registerSessionReducer");
	try {
		const loaded = await bindPreparedExtensions([first, second], dir.path());
		expect(loaded.errors).toHaveLength(1);
		expect(loaded.errors[0]!.error).toContain(firstPath);
		expect(loaded.errors[0]!.error).toContain(secondPath);
		const owned = registration.mock.calls.find(([item]) => item.id === kind)?.[0];
		if (!owned) throw new Error("The first extension did not register its reducer");
		const session = SessionManager.inMemory();
		session.appendCustomEntry(kind, { n: 1 });
		session.appendCustomEntry(kind, { n: 2 });
		const cut = compact(session, "kept");
		expect(session.readReducer(owned, undefined as never)).toBe(3);
		expect((await bindPreparedExtensions([first], dir.path())).errors).toEqual([]);
		const { tail, tailPath } = recordTail(session, cut.id);
		expect(
			registry.readSessionReducer(owned, tail, tailPath, Date.now(), undefined as never, session.getSessionId()),
		).toBe(3);
		const impostor = { ...owned, read: () => 999 };
		expect(() =>
			registry.readSessionReducer(impostor, tail, tailPath, Date.now(), undefined as never, session.getSessionId()),
		).toThrow(SessionHistoryNotLoadedError);
		const newer = registration.mock.calls.findLast(([item]) => item.id === kind)?.[0];
		if (!newer) throw new Error("The prepared owner did not rebind its reducer");
		const nextSession = SessionManager.inMemory();
		nextSession.appendCustomEntry(kind, { n: 7 });
		compact(nextSession, "new session");
		expect(nextSession.readReducer(newer, undefined as never)).toBe(7);
		expect(session.readReducer(owned, undefined as never)).toBe(3);
	} finally {
		registration.mockRestore();
	}
});

it("registerCarryRule rejects removed and unknown options by name instead of silently changing the consumer's state", () => {
	for (const field of ["fold", "project", "limit", "pathTime", "misspelledOption"]) {
		for (const short of [false, true]) {
			const rejected = () =>
				short
					? registerCarryRule("review.unknown-options", "all", { [field]: undefined } as CarryRuleOptions)
					: registerCarryRule("review.unknown-options", { rule: "newest", [field]: undefined } as CarryRuleSpec);
			expect(rejected).toThrow(TypeError);
			expect(rejected).toThrow(field);
			expect(rejected).toThrow("registerSessionReducer");
		}
	}
	// `rule` and `accepts` belong to the full form: as short options they would replace the rule name or go unread.
	for (const [field, value] of [
		["rule", undefined],
		["rule", "all"],
		["accepts", undefined],
		["accepts", () => true],
	] as const) {
		const rejected = () =>
			registerCarryRule("review.unknown-options", "none", { [field]: value } as CarryRuleOptions);
		expect(rejected).toThrow(TypeError);
		expect(rejected).toThrow(`"${field}"`);
	}
});

it("a multi-key expiry boundary is retained transitively without changing standalone reader answers", () => {
	setSystemTime(NOW);
	const kind = "review.transitive-keys";
	type Data = { keys: string[]; value: number; until: number };
	const data = (entry: SessionEntry): Data => {
		if (entry.type !== "custom") throw new Error("Expected the extension's entry");
		return entry.data as Data;
	};
	registerCarryRule(kind, { rule: "newest", key: entry => data(entry).keys, untilField: "until" });
	const session = SessionManager.inMemory();
	session.appendCustomEntry(kind, { keys: ["x", "y"], value: 1, until: NOW + 100 * HOUR });
	session.appendCustomEntry(kind, { keys: ["x", "z"], value: 2, until: NOW + HOUR });
	session.appendCustomEntry(kind, { keys: ["z"], value: 3, until: NOW + HOUR });
	compact(session, "first");
	setSystemTime(NOW + 2 * HOUR);
	const second = compact(session, "second");
	const read = (entries: readonly SessionEntry[]) => {
		const latest = new Map<string, Data>();
		for (const entry of entries) {
			if (entry.type === "custom" && entry.customType === kind)
				for (const key of data(entry).keys) latest.set(key, data(entry));
		}
		return Object.fromEntries(
			[...latest].filter(([, item]) => item.until > Date.now()).map(([key, item]) => [key, item.value]),
		);
	};
	const { all, tail } = recordTail(session, second.id);
	expect(read([...second.resume!.carried.map(item => item.entry), ...tail])).toEqual({ y: 1 });
	expect(read(all)).toEqual({ y: 1 });
	session.appendCustomEntry(kind, { keys: ["y"], value: 4, until: NOW + 100 * HOUR });
	const third = compact(session, "third");
	const later = recordTail(session, third.id);
	expect(read([...third.resume!.carried.map(item => item.entry), ...later.tail])).toEqual(read(later.all));
	expect(read(later.all)).toEqual({ y: 4 });
});

it("version 1 states that already lost a live cooldown are refused rather than carried into another record", () => {
	setSystemTime(NOW);
	const session = SessionManager.inMemory();
	session.appendCustomEntry("model-cooldown", { route: "anthropic/a", untilMs: NOW + 50 * HOUR });
	const first = compact(session, "kept");
	session.updateEntryBody(first.id, draft => {
		if (draft.type !== "compaction") throw new Error("Expected a compaction");
		draft.resume!.version = 1;
		draft.resume!.reducers.states[sessionFactsReducer.id] = Buffer.from(
			Bun.zstdCompressSync(Buffer.from(JSON.stringify(sessionFactsReducer.init()))),
		).toString("base64");
	});
	expect(readResumeRecord(first, session.getSessionId())).toBeUndefined();
	const { tail, tailPath } = recordTail(session, first.id);
	expect(() =>
		registry.readSessionReducer(sessionFactsReducer, tail, tailPath, NOW, undefined, session.getSessionId()),
	).toThrow(SessionHistoryNotLoadedError);
	expect(session.readReducer(sessionFactsReducer).cooldowns.map(item => item.data.route)).toEqual(["anthropic/a"]);
	compact(session, "second");
	expect(session.readReducer(sessionFactsReducer).cooldowns.map(item => item.data.route)).toEqual(["anthropic/a"]);
});

it("a clock rollback refolds a branch time that an ahead-of-clock compaction discarded", () => {
	const reducer = { ...branchTimeReducer, id: "review.rollback-branch-time" };
	registry.registerSessionReducer(reducer);
	setSystemTime(NOW);
	const session = SessionManager.inMemory();
	session.appendCustomEntry("relay-replay-delivered", { event_id: "old-event", at: NOW });
	setSystemTime(NOW + 100 * HOUR);
	compact(session, "expired at the first build");
	setSystemTime(NOW + 10 * HOUR);
	const second = compact(session, "live at the second build");
	const { tail, tailPath } = recordTail(session, second.id);
	const answer = registry.readSessionReducer(reducer, tail, tailPath, Date.now(), undefined, session.getSessionId());
	expect([...answer]).toEqual([["old-event", NOW]]);
	expect(answer).toEqual(
		registry.fullReadSessionReducer(reducer, session.getEntries(), session.getBranch(), Date.now(), undefined),
	);
});

it("registerCarryRule reports a removed option to the extension loader instead of loading with altered behavior", async () => {
	using dir = TempDir.createSync("@review-carry-loader-");
	const file = dir.join("removed-options.ts");
	await Bun.write(
		file,
		'export default api => api.registerCarryRule("review.removed-fold", { rule: "newest", fold: (_kept, entry) => entry });',
	);
	const prepared = await importExtensionModule(file, dir.path());
	const loaded = await bindPreparedExtensions([prepared], dir.path());
	expect(loaded.extensions).toEqual([]);
	expect(loaded.errors).toHaveLength(1);
	expect(loaded.errors[0]!.error).toContain("fold");
	expect(loaded.errors[0]!.error).toContain("registerSessionReducer");
});

it("different inline factories cannot share a reducer id through the same display name, while one factory can rebind", async () => {
	const kind = "review.inline-owner";
	const reducer: SessionReducer<{ sum: number }, number> = {
		id: kind,
		version: 1,
		scope: "path",
		retains: "the sum of values",
		init: () => ({ sum: 0 }),
		step(state, entry) {
			if (
				entry.type === "custom" &&
				entry.customType === kind &&
				isRecord(entry.data) &&
				typeof entry.data.n === "number"
			)
				state.sum += entry.data.n;
		},
		read: state => state.sum,
		validate: (state): state is { sum: number } => isRecord(state) && typeof state.sum === "number",
	};
	const first: ExtensionFactory = api => {
		api.registerSessionReducer(reducer);
	};
	const other: ExtensionFactory = api => {
		api.registerSessionReducer({ ...reducer, read: state => state.sum * 10 });
	};
	await loadExtensionFromFactory(first, process.cwd(), new EventBus(), new ExtensionRuntime(), "same-inline-name");
	const session = SessionManager.inMemory();
	session.appendCustomEntry(kind, { n: 3 });
	compact(session, "kept");
	expect(session.readReducer(reducer)).toBe(3);
	await loadExtensionFromFactory(first, process.cwd(), new EventBus(), new ExtensionRuntime(), "same-inline-name");
	expect(session.readReducer(reducer)).toBe(3);
	await expect(
		loadExtensionFromFactory(other, process.cwd(), new EventBus(), new ExtensionRuntime(), "same-inline-name"),
	).rejects.toThrow("cannot register");
	expect(session.readReducer(reducer)).toBe(3);
});

it("a recreated unowned host declaration consumes its valid record, while a changed declaration fences", () => {
	const kind = "review.host-declaration";
	const declaration = (): SessionReducer<{ count: number }, number> => ({
		id: kind,
		version: 1,
		scope: "path",
		retains: "the count of host ticks",
		init: () => ({ count: 0 }),
		step(state, entry) {
			if (entry.type === "custom" && entry.customType === kind) state.count++;
		},
		read: state => state.count,
		validate: (state): state is { count: number } => isRecord(state) && Number.isSafeInteger(state.count),
	});
	registry.registerSessionReducer(declaration());
	const session = SessionManager.inMemory();
	for (let n = 0; n < 3; n++) session.appendCustomEntry(kind, { n });
	const cut = compact(session, "kept");
	session.updateEntryBody(cut.id, draft => {
		if (draft.type !== "compaction") throw new Error("Expected a compaction");
		draft.resume!.reducers.states[kind] = Buffer.from(
			Bun.zstdCompressSync(Buffer.from(JSON.stringify({ count: 100 }))),
		).toString("base64");
	});
	const { tail, tailPath } = recordTail(session, cut.id);
	const current = declaration();
	expect(registry.readSessionReducer(current, tail, tailPath, Date.now(), undefined, session.getSessionId())).toBe(
		100,
	);
	expect(session.readReducer(current)).toBe(100);
	expect(() =>
		registry.readSessionReducer(
			{ ...declaration(), version: 2 },
			tail,
			tailPath,
			Date.now(),
			undefined,
			session.getSessionId(),
		),
	).toThrow(SessionHistoryNotLoadedError);
});
