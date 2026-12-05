import { afterAll, beforeAll, expect, it, setSystemTime } from "bun:test";
import {
	bindPreparedExtensions,
	importExtensionModule,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { buildResumeRecordCandidate, readResumeRecord } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	decodeReducerState,
	foldSessionReducers,
	registerSessionReducer,
	sessionReducersDigest,
	type SessionReducer,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { usageReducer } from "@oh-my-pi/pi-coding-agent/session/session-usage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { branchTimeReducer, branchTimesFullRead, branchTimesInWindow } from "./session-reducers-extension";

beforeAll(async () => {
	const prepared = await importExtensionModule(`${import.meta.dir}/session-reducers-extension.ts`, process.cwd());
	expect((await bindPreparedExtensions([prepared], process.cwd())).errors).toEqual([]);
});
afterAll(() => setSystemTime());

it("builds each reducer's state on a previous record's, through a JSON round trip under a moving clock, as from every entry", () => {
	const session = SessionManager.inMemory();
	session.appendModelChange("anthropic/test-model");
	session.appendMessage({ role: "user", content: "pending request", timestamp: 123 });
	session.appendCustomEntry("session_exit", { kind: "normal", reason: "done", recordedAt: "2026-12-01T00:00:00Z" });
	session.appendCustomEntry("session_exit", { kind: "fatal", reason: "failed", recordedAt: "2026-12-02T00:00:00Z" });
	session.appendCustomMessageEntry("relay-message", "card", true, { event_id: "7" });
	session.appendCustomEntry("relay-replay-delivered", { event_id: "7", at: 10 });
	session.appendCustomEntry("relay-replay-delivered", { event_id: "7", at: 999 });
	session.appendResetBoundary();
	const leaf = session.getLeafId()!;
	session.appendMessage({ role: "user", content: "side branch", timestamp: 124 });
	session.branch(leaf);
	session.appendMessage({ role: "user", content: "selected branch", timestamp: 125 });
	const entries = session.getEntries();
	const path = new Set(session.getBranch().map(entry => entry.id));
	for (let split = 0; split <= entries.length; split++) {
		const builtAt = Date.parse("2026-12-03T00:00:00Z") + split;
		setSystemTime(new Date(1000 + split));
		const first = foldSessionReducers(entries.slice(0, split), path, builtAt - 1);
		setSystemTime(new Date(100_000 - split));
		const composed = foldSessionReducers(entries.slice(split), path, builtAt, JSON.parse(JSON.stringify(first)));
		const anew = foldSessionReducers(entries, path, builtAt);
		for (const id of Object.keys(anew.states))
			expect(decodeReducerState(composed, id), `${id} at split ${split}`).toEqual(decodeReducerState(anew, id));
	}
});

it("refuses a record when a reducer version, module hash or captured setting changes", () => {
	const reducer: SessionReducer<{ count: number }, number> = {
		id: "fixture.digest",
		version: 1,
		scope: "file",
		retains: "the count of entries",
		init: () => ({ count: 0 }),
		step: state => {
			state.count++;
		},
		read: state => state.count,
		validate: (state): state is { count: number } => typeof state === "object" && state !== null && "count" in state,
	};
	const options = { moduleHash: "module-a", settings: { window: 25, nested: { a: 1, b: 2 } } };
	registerSessionReducer(reducer, options);
	const digest = sessionReducersDigest();
	registerSessionReducer(reducer, { moduleHash: "module-a", settings: { nested: { b: 2, a: 1 }, window: 25 } });
	expect(sessionReducersDigest()).toBe(digest);
	const session = SessionManager.inMemory();
	const keep = session.appendMessage({ role: "user", content: "kept", timestamp: 1 });
	const entry = session.getEntry(session.appendCompaction("summary", undefined, keep, 100)) as CompactionEntry;
	expect(readResumeRecord(entry)).toBeDefined();
	for (const [version, moduleHash, window] of [
		[2, "module-a", 25],
		[1, "module-b", 25],
		[1, "module-a", 50],
	] as const) {
		registerSessionReducer({ ...reducer, version }, { moduleHash, settings: { window, nested: { a: 1, b: 2 } } });
		expect(readResumeRecord(entry)).toBeUndefined();
	}
	registerSessionReducer(reducer, options);
	expect(readResumeRecord(entry)).toBeDefined();
	const broken = {
		...entry,
		resume: {
			...entry.resume!,
			reducers: {
				...entry.resume!.reducers!,
				states: { ...entry.resume!.reducers!.states, [usageReducer.id]: "invalid compressed state" },
			},
		},
	};
	expect(readResumeRecord(broken)).toBeUndefined();
});

it("folds reducer states from each entry in the form its stored line holds", () => {
	const texts: SessionReducer<{ texts: string[] }, string[]> = {
		id: "fixture.user-texts",
		version: 1,
		scope: "file",
		retains: "every user message's text",
		init: () => ({ texts: [] }),
		step(state, entry) {
			if (entry.type === "message" && entry.message.role === "user" && typeof entry.message.content === "string") {
				state.texts.push(entry.message.content);
			}
		},
		read: state => state.texts,
		validate: (state): state is { texts: string[] } =>
			typeof state === "object" && state !== null && "texts" in state,
	};
	registerSessionReducer(texts);
	const session = SessionManager.inMemory();
	session.appendMessage({ role: "user", content: "private body", timestamp: 1 });
	const keep = session.appendMessage({ role: "user", content: "kept", timestamp: 2 });
	const compaction = session.getEntry(session.appendCompaction("summary", undefined, keep, 100)) as CompactionEntry;
	const entries = session.getEntries();
	const candidate = buildResumeRecordCandidate({
		sessionId: session.getSessionId(),
		entries: entries.slice(0, -1),
		path: session.getBranch(compaction.parentId!),
		compaction,
		copy: entry => JSON.parse(JSON.stringify(entry).replaceAll("private body", "masked body")),
	});
	expect(decodeReducerState(candidate!.reducers, texts.id)).toEqual({ texts: ["masked body"] });
});

it("keeps the imported module hash when a prepared factory is rebound after its file changes", async () => {
	using root = TempDir.createSync("@reducer-module-");
	const file = root.join("extension.ts");
	const source = `export { default } from ${JSON.stringify(`${import.meta.dir}/session-reducers-extension.ts`)};\n`;
	await Bun.write(file, source);
	const prepared = await importExtensionModule(file, root.path());
	expect(prepared.error).toBeNull();
	const expected = new Bun.CryptoHasher("sha256").update(source).digest("hex");
	expect(prepared.moduleHash).toBe(expected);
	await Bun.write(file, `${source}// changed after import\n`);
	const result = await bindPreparedExtensions([prepared], root.path());
	expect(result.errors).toEqual([]);
	expect(result.extensions[0]!.moduleHash).toBe(expected);
});

it("preserves first branch times, including numeric keys, prototype names and nonfinite ledger values", () => {
	const entries: SessionEntry[] = [
		{
			type: "custom_message",
			customType: "relay-message",
			id: "a",
			parentId: null,
			timestamp: "2026-12-01T00:00:00Z",
			content: "card",
			display: true,
			details: { event_id: "9" },
		},
		{
			type: "custom_message",
			customType: "relay-message",
			id: "b",
			parentId: "a",
			timestamp: "2026-12-01T00:00:01Z",
			content: "card",
			display: true,
			details: { event_id: "2" },
		},
		{
			type: "custom",
			customType: "relay-replay-delivered",
			id: "c",
			parentId: "b",
			timestamp: "invalid",
			data: { event_id: "__proto__", at: NaN },
		},
		{
			type: "custom",
			customType: "relay-replay-delivered",
			id: "d",
			parentId: "c",
			timestamp: "invalid",
			data: { event_id: "9", at: Infinity },
		},
		{
			type: "custom",
			customType: "relay-replay-delivered",
			id: "e",
			parentId: "d",
			timestamp: "invalid",
			data: { event_id: "negative-zero", at: -0 },
		},
	];
	const snapshot = foldSessionReducers(entries, new Set(entries.map(entry => entry.id)), 0);
	const state = decodeReducerState(snapshot, branchTimeReducer.id);
	if (!branchTimeReducer.validate(state)) throw new Error("Invalid branch-time state");
	expect([...branchTimeReducer.read(state, 0)]).toEqual([...branchTimesInWindow(branchTimesFullRead(entries), 0)]);
});
