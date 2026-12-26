import { afterAll, beforeAll, expect, it, setSystemTime, spyOn } from "bun:test";
import type { AssistantMessage, ToolResultMessage, Usage } from "@oh-my-pi/pi-ai";
import { SessionHistoryNotLoadedError, type SessionReducer } from "@oh-my-pi/pi-coding-agent";
import { atomRefsReducer } from "@oh-my-pi/pi-coding-agent/atoms/session-refs";
import { EVAL_STATE_CONTEXT_TYPE } from "@oh-my-pi/pi-coding-agent/eval/state";
import {
	bindPreparedExtensions,
	importExtensionModule,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { HINDSIGHT_APPEND_PENDING_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/hindsight/append-entry";
import { MNEMOPI_RETAIN_CURSOR_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import { toCodes } from "@oh-my-pi/pi-coding-agent/hindsight/retain-entry";
import { MEMORY_RECALL_MESSAGE_TYPE, recallReducer } from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import { coreReducers, coreSessionReducers } from "@oh-my-pi/pi-coding-agent/session/core-reducers";
import { TOOL_EXECUTION_START_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import {
	GOAL_MODE_CONTEXT_MESSAGE_TYPE,
	MODEL_FALLBACK_NOTICE_TYPE,
	PLAN_MODE_CONTEXT_MESSAGE_TYPE,
	SKILL_PROMPT_MESSAGE_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { buildResumeRecordCandidate, readResumeRecord } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import {
	type CompactionEntry,
	GOAL_COMPLETED_CUSTOM_TYPE,
	SELECTOR_FALLBACK_SERVED_ENTRY_TYPE,
	type SessionEntry,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	branchFactsReducer,
	MEMORY_SNAPSHOT_ENTRY_TYPE,
	requestedModelRoleReducer,
} from "@oh-my-pi/pi-coding-agent/session/open-facts";
import { promptCacheReducer } from "@oh-my-pi/pi-coding-agent/session/prompt-cache-observation";
import { PROVIDER_REFUSAL_CUSTOM_TYPE, providerRefusalData } from "@oh-my-pi/pi-coding-agent/session/provider-refusal";
import {
	SCHEDULED_PROMPTS_CUSTOM_TYPE,
	scheduledPromptsReducer,
} from "@oh-my-pi/pi-coding-agent/session/scheduled-prompts";
import * as reducerRegistry from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import {
	type AnySessionReducer,
	decodeReducerState,
	foldSessionReducers,
	registerSessionReducer,
	sessionReducersDigest,
	SessionReducerReads,
	type SessionReducerOptions,
	type SessionReducerSnapshot,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { usageReducer } from "@oh-my-pi/pi-coding-agent/session/session-usage";
import { createTodoHudStateData, getLatestTodoPhasesFromEntries } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { isRecord, stringifyDeepJson, TempDir } from "@oh-my-pi/pi-utils";
import { ENTRY_PATCH_CUSTOM_TYPE } from "@oh-my-pi/pi-utils/entry-patches";
import { branchTimeReducer, branchTimesFullRead, branchTimesInWindow } from "./session-reducers-extension";
import { relayKinds, relayReads, relayReducer } from "./resume-record-relay-kinds";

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
	const carried = session.appendCustomEntry("fixture.copy-once", { text: "private body" });
	const keep = session.appendMessage({ role: "user", content: "kept", timestamp: 2 });
	const compaction = session.getEntry(session.appendCompaction("summary", undefined, keep, 100)) as CompactionEntry;
	const entries = session.getEntries();
	const copies = new Map<string, number>();
	const candidate = buildResumeRecordCandidate({
		sessionId: session.getSessionId(),
		entries: entries.slice(0, -1),
		path: session.getBranch(compaction.parentId!),
		compaction,
		copy: entry => {
			copies.set(entry.id, (copies.get(entry.id) ?? 0) + 1);
			return JSON.parse(JSON.stringify(entry).replaceAll("private body", "masked body"));
		},
	});
	expect(decodeReducerState(candidate!.reducers, texts.id)).toEqual({ texts: ["masked body"] });
	expect(candidate!.carried.find(item => item.entry.id === carried)?.entry).toMatchObject({
		data: { text: "masked body" },
	});
	expect([...copies.values()]).toEqual([1, 1]);
});

it("keeps the imported module hash when a prepared factory is rebound after its file changes", async () => {
	using root = TempDir.createSync("@reducer-module-");
	const file = root.join("extension.ts");
	const source = `import { branchTimeReducer } from ${JSON.stringify(`${import.meta.dir}/session-reducers-extension.ts`)};
export default api => api.registerSessionReducer({ ...branchTimeReducer, id: ${JSON.stringify(`fixture.rebound-hash.${root.path()}`)} });
`;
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

it("strictly rejects invalid records for partial reads and folds complete history for full readers", () => {
	const texts: SessionReducer<{ texts: string[] }, string[]> = {
		id: "fixture.record-validation",
		version: 1,
		scope: "path",
		retains: "all user text",
		init: () => ({ texts: [] }),
		step(state, entry) {
			if (entry.type === "message" && entry.message.role === "user" && typeof entry.message.content === "string")
				state.texts.push(entry.message.content);
		},
		read: state => [...state.texts],
		validate: (state): state is { texts: string[] } =>
			typeof state === "object" &&
			state !== null &&
			"texts" in state &&
			Array.isArray(state.texts) &&
			state.texts.every(text => typeof text === "string"),
	};
	registerSessionReducer(texts);
	const encoded = (state: unknown) =>
		Buffer.from(Bun.zstdCompressSync(Buffer.from(JSON.stringify(state)))).toString("base64");
	const cases: [string, (record: NonNullable<CompactionEntry["resume"]>) => void][] = [
		[
			"another session",
			record => {
				record.sessionId = "another-session";
			},
		],
		[
			"wrong version",
			record => {
				record.version = 999 as never;
			},
		],
		[
			"wrong rules",
			record => {
				record.rules = "old-rules";
			},
		],
		[
			"nonfinite build time",
			record => {
				record.builtAt = NaN;
			},
		],
		[
			"future build time",
			record => {
				record.builtAt = Date.now() + 3_600_000;
			},
		],
		[
			"bad count",
			record => {
				record.entryCount = -1;
			},
		],
		[
			"bad cut",
			record => {
				record.cutEntryId = "";
			},
		],
		[
			"missing cut",
			record => {
				record.cutEntryId = "not-loaded";
			},
		],
		[
			"bad ids",
			record => {
				record.ids!.filters[0]!.count++;
			},
		],
		[
			"bad carried metadata",
			record => {
				record.carried = [{ entry: {} as SessionEntry, onPath: true }];
			},
		],
		[
			"wrong reducer digest",
			record => {
				record.reducers.digest = "old-reducers";
			},
		],
		[
			"missing reducer state",
			record => {
				delete record.reducers.states[texts.id];
			},
		],
		[
			"unreadable target state",
			record => {
				record.reducers.states[texts.id] = "unreadable";
			},
		],
		[
			"invalid target shape",
			record => {
				record.reducers.states[texts.id] = encoded({ wrong: true });
			},
		],
		[
			"unreadable other reducer",
			record => {
				record.reducers.states[usageReducer.id] = "unreadable";
			},
		],
		[
			"missing store mask rules",
			record => {
				Reflect.deleteProperty(record, "storeMaskRules");
			},
		],
	];
	for (const [label, corrupt] of cases) {
		const session = SessionManager.inMemory();
		session.appendMessage({ role: "user", content: "before the cut", timestamp: 1 });
		const keep = session.appendMessage({ role: "user", content: "retained tail", timestamp: 2 });
		const compaction = session.getEntry(session.appendCompaction("summary", undefined, keep, 100)) as CompactionEntry;
		const record = structuredClone(compaction.resume!);
		corrupt(record);
		Object.defineProperty(compaction, "resume", {
			value: record,
			writable: true,
			enumerable: true,
			configurable: true,
		});
		const entries = session.getEntries();
		const path = session.getBranch();
		const cut = entries.findIndex(entry => entry.id === keep);
		const reads = new SessionReducerReads();
		expect(session.readReducer(texts), `${label}: manager full fallback`).toEqual([
			"before the cut",
			"retained tail",
		]);
		expect(
			() =>
				reads.read(
					texts,
					entries.slice(cut),
					path.slice(cut),
					"0",
					Date.now(),
					undefined,
					false,
					() => true,
					session.getSessionId(),
				),
			label,
		).toThrow(SessionHistoryNotLoadedError);
	}
});

it("uses valid record state for partial reads and requires full history when records are disabled", () => {
	const session = SessionManager.inMemory();
	session.appendCredentialPin("provider", "prefix-pin");
	const keep = session.appendMessage({ role: "user", content: "tail", timestamp: 1 });
	const compaction = session.getEntry(session.appendCompaction("summary", undefined, keep, 100)) as CompactionEntry;
	const entries = session.getEntries().slice(1);
	const path = session.getBranch().slice(1);
	const reads = new SessionReducerReads();
	const read = (allow: boolean) =>
		reads.read(
			branchFactsReducer,
			entries,
			path,
			String(allow),
			Date.now(),
			undefined,
			false,
			() => allow,
			session.getSessionId(),
		);
	expect(read(true).credentialPins.get("provider")?.hash).toBe("prefix-pin");
	expect(() => read(false)).toThrow(SessionHistoryNotLoadedError);
	const deferred = { ...compaction, resume: { ...compaction.resume!, rules: "not-bound-yet" } };
	expect(readResumeRecord(deferred, session.getSessionId(), { deferDeclarations: true })).toBeDefined();
	expect(readResumeRecord(deferred, session.getSessionId())).toBeUndefined();
});

it("bounds snapshot validation across readers and rechecks changed bytes, validators and registrations", () => {
	let validations = 0;
	let limit = 10;
	const witness: SessionReducer<{ count: number }, number> = {
		id: "fixture.snapshot-validation-work",
		version: 1,
		scope: "path",
		retains: "the number of messages before the cut",
		init: () => ({ count: 0 }),
		step(state, entry) {
			if (entry.type === "message") state.count++;
		},
		read: state => state.count,
		validate(state): state is { count: number } {
			validations++;
			return (
				typeof state === "object" &&
				state !== null &&
				"count" in state &&
				typeof state.count === "number" &&
				Number.isSafeInteger(state.count) &&
				state.count <= limit
			);
		},
	};
	const options = { settings: () => ({ limit }) };
	registerSessionReducer(witness, options);
	const session = SessionManager.inMemory();
	session.appendCredentialPin("provider", "prefix-pin");
	const keep = session.appendMessage({ role: "user", content: "tail", timestamp: 1 });
	const compaction = session.getEntry(session.appendCompaction("summary", undefined, keep, 100)) as CompactionEntry;
	const record = structuredClone(compaction.resume!);
	compaction.resume = record;
	const entries = session.getEntries().slice(1);
	const path = session.getBranch().slice(1);
	const read = () =>
		reducerRegistry.readSessionReducer(
			branchFactsReducer,
			entries,
			path,
			Date.now(),
			undefined,
			session.getSessionId(),
		);
	const encoded = (state: unknown) =>
		Buffer.from(Bun.zstdCompressSync(Buffer.from(JSON.stringify(state)))).toString("base64");
	validations = 0;
	for (let query = 0; query < 3; query++) expect(read().credentialPins.get("provider")?.hash).toBe("prefix-pin");
	expect(validations, "unchanged non-target state is validated once, not once per reader").toBe(1);

	// A valid target must still be refused when another reducer's state changes to an invalid shape.
	record.reducers.states[witness.id] = encoded({ count: "invalid" });
	expect(read).toThrow(SessionHistoryNotLoadedError);
	record.reducers.states[witness.id] = encoded({ count: 2 });
	expect(read().credentialPins.get("provider")?.hash).toBe("prefix-pin");
	expect(validations).toBe(3);

	const validate = witness.validate;
	try {
		witness.validate = (_state): _state is { count: number } => false;
		expect(read).toThrow(SessionHistoryNotLoadedError);
		witness.validate = validate;
		expect(read().credentialPins.get("provider")?.hash).toBe("prefix-pin");
		// Relabeling unchanged bytes with a new settings digest must still revalidate them.
		limit = 1;
		record.reducers.digest = sessionReducersDigest();
		expect(read).toThrow(SessionHistoryNotLoadedError);
		limit = 10;
		record.reducers.digest = sessionReducersDigest();
		expect(read().credentialPins.get("provider")?.hash).toBe("prefix-pin");
		registerSessionReducer({ ...witness }, options);
		validations = 0;
		expect(read().credentialPins.get("provider")?.hash).toBe("prefix-pin");
		expect(validations, "rebinding the same declaration must revalidate its state").toBe(1);
	} finally {
		// The registry has no way to remove the witness, and later tests fold it from a previous record's states, so
		// it must accept every count their sessions build.
		limit = Number.MAX_SAFE_INTEGER;
		witness.validate = validate;
		registerSessionReducer(witness, options);
	}
});

it("keeps later in-window uncertainty after an earlier uncertain card or delivery ages out", () => {
	const start = Date.parse("2026-12-01T00:00:00Z");
	const entry = (id: string, at: number): SessionEntry => ({
		type: "custom",
		id,
		parentId: null,
		timestamp: new Date(at).toISOString(),
		customType: "relay-replay-delivered",
		data: { event_id: "E", at },
	});
	const original = branchTimeReducer.init();
	branchTimeReducer.step(original, entry("first", start), { onPath: true });
	const bounded = branchTimeReducer.bound!(original, start + 100 * 3_600_000);
	branchTimeReducer.step(bounded, entry("repeat-old", start + 10 * 3_600_000), { onPath: true });
	branchTimeReducer.step(bounded, entry("repeat-new", start + 101 * 3_600_000), { onPath: true });
	expect(() => branchTimeReducer.read(bounded, start + 102 * 3_600_000, undefined)).toThrow(
		SessionHistoryNotLoadedError,
	);
	expect([
		...branchTimesInWindow(
			branchTimesFullRead([
				entry("first", start),
				entry("repeat-old", start + 10 * 3_600_000),
				entry("repeat-new", start + 101 * 3_600_000),
			]),
			start + 102 * 3_600_000,
		),
	]).toEqual([]);
});

it("executes the documented bounded delivery example against a full fold after a forgotten event is redelivered", async () => {
	using root = TempDir.createSync("@delivery-doc-");
	const docs = await Bun.file(`${import.meta.dir}/../../../../docs/extensions.md`).text();
	const source = /```ts\n(\/\/ delivery-window\.ts\n[\s\S]*?)```/.exec(docs)?.[1];
	if (!source) throw new Error("Missing executable delivery-window example");
	const file = root.join("extension.ts");
	await Bun.write(file, source);
	const registration = spyOn(reducerRegistry, "registerSessionReducer");
	try {
		const prepared = await importExtensionModule(file, root.path());
		expect((await bindPreparedExtensions([prepared], root.path())).errors).toEqual([]);
		const reducer = registration.mock.calls.find(([item]) => item.id === "com.example.my-extension.deliveries")?.[0];
		if (!reducer) throw new Error("The documented extension did not register its delivery reducer");
		const hour = 3_600_000;
		const delivery = (at: number): SessionEntry => ({
			type: "custom",
			id: String(at),
			parentId: null,
			timestamp: new Date(at).toISOString(),
			customType: "com.example.my-extension.delivered",
			data: { event: "E", at },
		});
		const full = reducer.init();
		reducer.step(full, delivery(0), { onPath: true });
		const bounded = reducer.bound!(structuredClone(full), 100 * hour);
		reducer.step(full, delivery(100 * hour), { onPath: true });
		reducer.step(bounded, delivery(100 * hour), { onPath: true });
		expect(reducer.read(bounded, 101 * hour, undefined as never)).toEqual(
			reducer.read(full, 101 * hour, undefined as never),
		);
		expect(reducer.read(bounded, 101 * hour, undefined as never)).toEqual([["E", 100 * hour]]);
		expect(() => reducer.read(bounded, 101 * hour, 0 as never)).toThrow(SessionHistoryNotLoadedError);
	} finally {
		registration.mockRestore();
	}
});

it("retains the relay's later uncertainty when an earlier uncertain redelivery is outside the read window", () => {
	const kinds = relayKinds("uncertain-relay-");
	const reducer = relayReducer(kinds);
	const delivery = (id: string, hour: number): SessionEntry => ({
		type: "custom",
		id,
		parentId: null,
		timestamp: new Date(hour * 3_600_000).toISOString(),
		customType: kinds.replayDelivered,
		data: { event_id: "E", at: hour * 3_600_000 },
	});
	const entries = [delivery("first", 0), delivery("old-repeat", 10), delivery("new-repeat", 101)];
	const full = reducer.init();
	reducer.step(full, entries[0]!, { onPath: true });
	const bounded = reducer.bound!(structuredClone(full), 100 * 3_600_000);
	for (const entry of entries.slice(1)) {
		reducer.step(full, entry, { onPath: true });
		reducer.step(bounded, entry, { onPath: true });
	}
	const now = 102 * 3_600_000;
	expect(() => reducer.read(bounded, now, { events: [] })).toThrow(SessionHistoryNotLoadedError);
	expect(reducer.read(full, now, { events: [] }).ledger).toEqual(
		relayReads(kinds, entries, entries, now, "session", []).ledger,
	);
	expect(reducer.read(full, now, { events: [] }).ledger).toEqual([]);
});

/** Usage whose cost is a binary fraction, so sums in any grouping are exact. */
function foldUsage(input: number, cost: number): Usage {
	return {
		input,
		output: 2,
		cacheRead: 1,
		cacheWrite: 0,
		totalTokens: input + 3,
		cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
	};
}

function foldReply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: foldUsage(10, 0.25),
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function foldToolResult(toolCallId: string, toolName: string, details: unknown): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text: `${toolName} done` }],
		isError: false,
		details,
		timestamp: Date.now(),
	};
}

/**
 * Entries of the kinds the core reducers declare and of the kinds only the full-walk reducers take, each where it
 * changes a reducer that reads it. Some of those changes are reset or overwritten later, where only a comparison after
 * each entry sees them.
 */
function appendCoreKinds(session: SessionManager, round: number): string {
	const digest = `d${round % 2}`;
	const request = session.appendMessage({
		role: "user",
		content: `request ${round}`,
		richText: [
			`request ${round} `,
			{ type: "secret", id: `secret-${round}` },
			{ type: "image", n: 1, ref: round },
			{ type: "paste", n: 1, ref: round, content: "pasted", wrapped: true },
		],
		timestamp: Date.now(),
	});
	session.appendMessage({
		role: "custom",
		customType: "image-attachment",
		content: "attached image",
		display: true,
		details: { ref: 100 + round },
		timestamp: Date.now(),
	});
	const answer = session.appendMessage({
		...foldReply(`answer ${round}`),
		usage: { ...foldUsage(10, 0.25), cacheRead: 50, cacheWrite: 100 },
	});
	session.appendModelUsage(
		{
			purpose: "cache-refresh",
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: foldUsage(1, 0.0625),
			stopReason: "stop",
			cacheRefresh: { sentAt: Date.now(), hit: round % 2 === 1 },
		},
		{ sessionId: session.getSessionId(), parentId: session.getLeafId() },
	);
	const change = session.appendModelChange(`anthropic/claude-haiku-${round}`, round % 2 ? "smol" : "default");
	session.appendCustomEntry(SELECTOR_FALLBACK_SERVED_ENTRY_TYPE, { entryId: change });
	session.appendCustomMessageEntry(MODEL_FALLBACK_NOTICE_TYPE, `now on claude-haiku-${round}`, false);
	session.appendThinkingLevelChange(round % 2 ? "high" : "low");
	session.appendSamplingChange({ temperature: round / 10 });
	session.appendServiceTierChange({ openai: round % 2 ? "priority" : "flex" });
	session.appendTtsrInjection([`rule-${round}`]);
	session.appendCredentialPin("anthropic", `anthropic-${round}`);
	session.appendModeChange("goal", { goal: { objective: `goal ${round}` } });
	session.appendModeChange("none", { approvedPlanFilePath: `/plans/plan-${round}.md` });
	session.appendCustomMessageEntry(PLAN_MODE_CONTEXT_MESSAGE_TYPE, `plan ${round}`, false);
	session.appendCustomMessageEntry(GOAL_MODE_CONTEXT_MESSAGE_TYPE, `goal ${round}`, false);
	session.appendCustomMessageEntry(
		SKILL_PROMPT_MESSAGE_TYPE,
		"follow the review skill",
		true,
		{
			richText: [
				{ type: "skill", name: "review" },
				{ type: "secret", id: `skill-secret-${round}` },
			],
			argsRichText: ["check ", { type: "secret", id: `arg-secret-${round}` }],
		},
		"user",
	);
	session.appendCustomEntry("autoresearch-control", { mode: round % 2 ? "on" : "off", goal: `research ${round}` });
	session.appendMessage({
		...foldReply(""),
		content: [{ type: "toolCall", id: `call-todo-${round}`, name: "todo", arguments: {} }],
		stopReason: "toolUse",
	});
	session.appendMessage(
		foldToolResult(`call-todo-${round}`, "todo", { op: "replace", phases: [{ name: `phase ${round}`, tasks: [] }] }),
	);
	session.appendCustomEntry("user_todo_edit", { phases: [{ name: `edited ${round}`, tasks: [] }] });
	session.appendCustomEntry(
		"todo_hud_state",
		createTodoHudStateData(session.getBranch(), getLatestTodoPhasesFromEntries(session.getBranch()), "dismissed"),
	);
	session.appendMessage(
		foldToolResult(`call-checkpoint-${round}`, "checkpoint", { startedAt: new Date().toISOString() }),
	);
	session.appendMessage({
		...foldReply(""),
		content: [{ type: "toolCall", id: `call-bash-${round}`, name: "bash", arguments: { command: "checkpoint go" } }],
		stopReason: "toolUse",
	});
	session.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, { toolCallId: `call-bash-${round}`, toolName: "bash" });
	session.appendMessage(
		foldToolResult(`call-bash-${round}`, "bash", {
			toolCommands: [{ tool: "checkpoint", mode: "execute", exitCode: 0, inner: { goal: "go" } }],
		}),
	);
	session.appendMessage({ role: "developer", content: `developer note ${round}`, timestamp: Date.now() });
	session.appendMessage({
		role: "bashExecution",
		command: `echo ${round}`,
		output: `${round}`,
		exitCode: 0,
		cancelled: false,
		truncated: false,
		timestamp: Date.now(),
	});
	session.appendMessage({
		role: "pythonExecution",
		code: `print(${round})`,
		output: `${round}`,
		exitCode: 0,
		cancelled: false,
		truncated: false,
		timestamp: Date.now(),
	});
	session.appendMessage({
		role: "hookMessage",
		customType: "hook-note",
		content: `hook note ${round}`,
		display: false,
		timestamp: Date.now(),
	});
	session.appendMessage({
		role: "fileMention",
		files: [{ path: `notes-${round}.md`, content: `notes ${round}` }],
		timestamp: Date.now(),
	});
	session.appendCustomMessageEntry(EVAL_STATE_CONTEXT_TYPE, `eval state ${round}`, false);
	void session.setSessionName(`title ${round}`, "user");
	session.appendCustomEntry(ENTRY_PATCH_CUSTOM_TYPE, { patches: [{ entryId: answer, message: { continued: true } }] });
	session.appendCustomEntry(GOAL_COMPLETED_CUSTOM_TYPE, { objective: `goal ${round}` });
	session.appendCustomMessageEntry("rewind-report", "rewound\nReport:\ndone", false, {
		startedAt: new Date().toISOString(),
		rewoundAt: new Date().toISOString(),
		report: "done",
	});
	session.appendCustomEntry("model-candidates", {
		role: "default",
		primary: `anthropic/m${round}`,
		chain: [`openai/c${round}`],
	});
	session.appendCustomEntry("provider-fallbacks", { version: 1, fallbacks: [] });
	session.appendCustomEntry("model-cooldown", {
		route: `anthropic/r${round}`,
		untilMs: Date.now() + 3_600_000,
		cause: "rate",
	});
	session.appendCustomEntry(
		PROVIDER_REFUSAL_CUSTOM_TYPE,
		providerRefusalData({
			...foldReply(`refused ${round}`),
			stopReason: "error",
			stopDetails: { type: "refusal", category: "reasoning_extraction", explanation: null },
			errorMessage: "Refusal (reasoning_extraction)",
			demotedReasoningBlocks: round,
		}),
	);
	session.appendCustomEntry("model_mention", {
		agent: `m${round}`,
		selector: `anthropic/claude-haiku-${round}`,
		name: `haiku ${round}`,
	});
	session.appendCustomEntry("experimental_context_notes", { version: 1, text: `notes ${round}` });
	session.appendCustomEntry("date-cwd-reminder", {
		conversation: "c",
		turn: `user#${round}`,
		reminder: `Current date: 2026-12-0${round}.`,
		placement: "prefix",
	});
	session.appendCustomEntry("system-prompt", {
		digest,
		blocks: [`prompt ${round}`],
		toolNames: [],
		xdevNames: [],
		skills: [],
		operatorDigest: "o",
	});
	session.appendCustomEntry("system-prompt", {
		modelKey: "openai/gpt-5",
		reasoningBoundary: { through: round, epoch: `epoch-${round}` },
	});
	session.appendCustomEntry("system-prompt-digest", digest);
	session.appendCustomEntry("tool-definitions", [
		{ name: `tool-${round}`, description: `tool ${round}`, parameters: { type: "object", properties: {} } },
	]);
	session.appendCustomEntry("tool-definitions-digest", `tools-${digest}`);
	session.appendCustomEntry("system-prompt-hold", { digest, since: round });
	session.appendCustomEntry("system-prompt-held-settings", { digest, hold: `h${round}`, settings: [] });
	session.appendCustomEntry("system-prompt-hold-end", { digest });
	session.appendCustomEntry("system-prompt-hold", { digest: `unended-${round}`, since: round });
	session.appendCustomEntry("hindsight_retain", { version: 1, scope: `bank-${round % 2}`, lastEntryId: request });
	session.appendCustomEntry(HINDSIGHT_APPEND_PENDING_ENTRY_TYPE, {
		version: 1,
		scopeCodes: toCodes(`bank-${round % 2}`),
		lastEntryCodes: toCodes(request),
		documentCodes: toCodes(`document-${round % 2}`),
		operationCodes: toCodes(`operation-${round}`),
		replace: false,
		parts: [`window ${round}`],
		sourceTime: Date.now(),
		sessionIdCodes: toCodes(session.getSessionId()),
		metadata: {},
		entities: [],
	});
	session.appendCustomEntry(MNEMOPI_RETAIN_CURSOR_ENTRY_TYPE, { scope: `bank-${round % 2}`, userTurns: round });
	session.appendCustomEntry("memory_recall", { version: 1, scope: "memory", text: `recall ${round}`, memories: [] });
	session.appendCustomMessageEntry("memory-recall-changes", "changes", false, { scope: "memory", memories: [] });
	session.appendCustomMessageEntry(MEMORY_RECALL_MESSAGE_TYPE, `recall ${round}`, false);
	session.appendCustomEntry(MEMORY_SNAPSHOT_ENTRY_TYPE, {
		root: "/memory",
		summary: `summary ${round}`,
		learned: `- lesson ${round}`,
	});
	session.appendCustomEntry("provider-image-drop", {
		version: 1,
		turn: `user#${round}`,
		budget: 8,
		dropped: [`image-${round}`],
	});
	session.appendCustomEntry(SCHEDULED_PROMPTS_CUSTOM_TYPE, {
		nextId: round + 1,
		prompts: [{ id: round, text: `later ${round}`, dueAt: Date.now() + 60_000, createdAt: Date.now() }],
	});
	session.appendCustomEntry("session_exit", {
		reason: "exit",
		kind: "normal",
		recordedAt: new Date().toISOString(),
		pendingToolCalls: [],
	});
	session.appendCustomMessageEntry("session-transfer", "moved", true, {
		kind: "arrived",
		fromCwd: `/host-${round}`,
		cwd: "/here",
	});
	session.branchWithSummary(session.getLeafId(), `summary of branch ${round}`);
	session.appendLabelChange(request, `label ${round}`);
	return request;
}

/**
 * {@link appendCoreKinds} on the branch and on a side branch it leaves, before and after a compaction and a reset, so a
 * path-scope reducer passes over entries that a file-scope one steps.
 */
function coreKindsSession(): SessionManager {
	setSystemTime(new Date("2026-12-02T00:00:00Z"));
	const session = SessionManager.inMemory();
	session.appendSessionInit({ systemPrompt: ["system"], task: "task", tools: ["read"] });
	session.appendModelChange("anthropic/claude-sonnet-4-5");
	const first = appendCoreKinds(session, 1);
	const tip = session.getLeafId()!;
	session.branch(first);
	appendCoreKinds(session, 2);
	session.branch(tip);
	const kept = appendCoreKinds(session, 3);
	session.appendCompaction("summary", undefined, kept, 1000);
	session.appendResetBoundary();
	appendCoreKinds(session, 4);
	return session;
}

/**
 * Each core reducer's state after `entries` as JSON text, the bytes a record compresses, from a fold of that reducer
 * alone that hands each step a context of its own.
 */
function referenceStateTexts(
	entries: readonly SessionEntry[],
	onPath: ReadonlySet<string>,
	builtAt: number,
	base?: SessionReducerSnapshot,
): Record<string, string> {
	const texts: Record<string, string> = {};
	for (const reducer of coreReducers()) {
		let state = base ? decodeReducerState(base, reducer.id) : reducer.init();
		if (!reducer.validate(state)) throw new Error(`Invalid state of session reducer ${reducer.id}`);
		for (const entry of entries) {
			const entryOnPath = onPath.has(entry.id);
			if (reducer.scope === "file" || entryOnPath) reducer.step(state, entry, { onPath: entryOnPath });
		}
		if (reducer.bound) state = reducer.bound(state, builtAt);
		texts[reducer.id] = stringifyDeepJson(state) ?? "null";
	}
	return texts;
}

/** Text, not decoded values: the bytes a record compresses must match, key order included. */
function storedStateTexts(snapshot: SessionReducerSnapshot): Record<string, string> {
	const texts: Record<string, string> = {};
	for (const reducer of coreReducers()) {
		const compressed = Buffer.from(snapshot.states[reducer.id]!, "base64");
		texts[reducer.id] = Buffer.from(Bun.zstdDecompressSync(compressed)).toString("utf8");
	}
	return texts;
}

function entryKind(entry: SessionEntry): string {
	if (entry.type === "custom" || entry.type === "custom_message") return `${entry.type}:${entry.customType}`;
	return entry.type === "message" ? `message:${entry.message.role}` : entry.type;
}

function readsKind(read: string, kind: string): boolean {
	return read === kind || (!read.includes(":") && kind.startsWith(`${read}:`));
}

/** Observe state-changing kinds without using `reads`, so an omitted declaration cannot hide its own witness. */
function stepReactions(
	reducer: AnySessionReducer,
	entries: readonly SessionEntry[],
	onPath: ReadonlySet<string>,
): { branchKinds: Set<string>; changedOnBranch: Set<string>; changed: Set<string> } {
	const state = reducer.init();
	const branchKinds = new Set<string>();
	const changedOnBranch = new Set<string>();
	const changed = new Set<string>();
	for (const entry of entries) {
		const entryOnPath = onPath.has(entry.id);
		if (reducer.scope === "path" && !entryOnPath) continue;
		const kind = entryKind(entry);
		if (entryOnPath) branchKinds.add(kind);
		const before = stringifyDeepJson(state);
		reducer.step(state, entry, { onPath: entryOnPath });
		if (stringifyDeepJson(state) === before) continue;
		changed.add(kind);
		if (entryOnPath) changedOnBranch.add(kind);
	}
	return { branchKinds, changedOnBranch, changed };
}

it("steps each core reducer in a record fold over the entries of the kinds it reads alone", () => {
	const session = coreKindsSession();
	const entries = session.getEntries();
	const onPath = new Set(session.getBranch().map(entry => entry.id));
	const steps = new Map(coreReducers().map(reducer => [reducer.id, spyOn(reducer, "step")]));
	try {
		foldSessionReducers(entries, onPath, Date.now());
		const stepped = (reducer: { readonly id: string }) =>
			steps.get(reducer.id)!.mock.calls.map(([, entry, context]) => [entry.id, context.onPath]);
		const inFileOrder = (scope: "path" | "file", takes: (entry: SessionEntry) => boolean) =>
			entries
				.filter(entry => (scope === "file" || onPath.has(entry.id)) && takes(entry))
				.map(entry => [entry.id, onPath.has(entry.id)]);
		expect(stepped(requestedModelRoleReducer)).toEqual(inFileOrder("path", entry => entry.type === "model_change"));
		expect(stepped(scheduledPromptsReducer)).toEqual(
			inFileOrder("file", entry => entry.type === "custom" && entry.customType === SCHEDULED_PROMPTS_CUSTOM_TYPE),
		);
		expect(stepped(atomRefsReducer)).toEqual(
			inFileOrder(
				"path",
				entry => entry.type === "message" && (entry.message.role === "user" || entry.message.role === "custom"),
			),
		);
		expect(stepped(promptCacheReducer)).toEqual(
			inFileOrder(
				"path",
				entry =>
					(entry.type === "message" && entry.message.role === "assistant") ||
					(entry.type === "custom" &&
						(entry.customType === "system-prompt-digest" || entry.customType === "tool-definitions-digest")) ||
					entry.type === "model_usage" ||
					entry.type === "compaction" ||
					entry.type === "reset_boundary",
			),
		);
		expect(stepped(usageReducer)).toEqual(inFileOrder("file", () => true));
		expect(stepped(recallReducer)).toEqual(inFileOrder("path", () => true));
		const total = [...steps.values()].reduce((sum, step) => sum + step.mock.calls.length, 0);
		expect(total, `${total} steps of ${steps.size} reducers over ${entries.length} entries`).toBeLessThan(
			(entries.length * steps.size) / 3,
		);
	} finally {
		for (const step of steps.values()) step.mockRestore();
	}
});

it("names in each core reducer's reads the kinds whose entries change its state in this session, each needed, and none only where every kind does", () => {
	const session = coreKindsSession();
	const entries = session.getEntries();
	const onPath = new Set(session.getBranch().map(entry => entry.id));
	const mismatches: string[] = [];
	for (const [reducer, options] of coreSessionReducers()) {
		const { reads } = options as { readonly reads?: readonly string[] };
		const { branchKinds, changedOnBranch, changed } = stepReactions(reducer, entries, onPath);
		if (reads === undefined) {
			for (const kind of branchKinds) {
				if (changedOnBranch.has(kind)) continue;
				mismatches.push(`${reducer.id} reads every kind, but no ${kind} changes it`);
			}
			continue;
		}
		for (const kind of changed) {
			if (reads.some(read => readsKind(read, kind))) continue;
			mismatches.push(`${reducer.id} does not read ${kind}, which changes it`);
		}
		for (const read of reads) {
			const needed = [...changed].some(
				kind => readsKind(read, kind) && !reads.some(other => other !== read && readsKind(other, kind)),
			);
			if (!needed) mismatches.push(`${reducer.id} reads ${read}, which changes it nowhere here`);
		}
	}
	expect(mismatches).toEqual([]);
});

it("hands the core reducers' steps at most one context per entry in a record fold", () => {
	const session = coreKindsSession();
	const entries = session.getEntries();
	const onPath = new Set(session.getBranch().map(entry => entry.id));
	const steps = coreReducers().map(reducer => spyOn(reducer, "step"));
	try {
		foldSessionReducers(entries, onPath, Date.now());
		const contexts = steps.flatMap(step => step.mock.calls.map(([, , context]) => context));
		expect(contexts.length).toBeGreaterThan(2 * entries.length);
		expect(
			new Set(contexts).size,
			`${contexts.length} steps of ${steps.length} reducers over ${entries.length} entries`,
		).toBeLessThanOrEqual(entries.length);
	} finally {
		for (const step of steps) step.mockRestore();
	}
});

it("encodes each core reducer's state as a fold of that reducer alone, from init and from a previous record's states", () => {
	const session = coreKindsSession();
	const entries = session.getEntries();
	const onPath = new Set(session.getBranch().map(entry => entry.id));
	const builtAt = Date.parse("2026-12-02T01:00:00Z");
	expect(storedStateTexts(foldSessionReducers(entries, onPath, builtAt))).toEqual(
		referenceStateTexts(entries, onPath, builtAt),
	);
	const compaction = entries.find((entry): entry is CompactionEntry => entry.type === "compaction")!;
	const split = entries.findIndex(entry => entry.id === compaction.firstKeptEntryId);
	expect(split).toBeGreaterThan(0);
	const base = foldSessionReducers(entries.slice(0, split), onPath, builtAt - 1);
	const tail = entries.slice(split);
	expect(storedStateTexts(foldSessionReducers(tail, onPath, builtAt, base))).toEqual(
		referenceStateTexts(tail, onPath, builtAt, base),
	);
});

it("encodes each core reducer's state as a fold of that reducer alone after every prefix of the session", () => {
	const session = coreKindsSession();
	const entries = session.getEntries();
	const onPath = new Set(session.getBranch().map(entry => entry.id));
	const builtAt = Date.parse("2026-12-02T01:00:00Z");
	const differ: string[] = [];
	for (let length = 0; length <= entries.length; length++) {
		const prefix = entries.slice(0, length);
		const stored = storedStateTexts(foldSessionReducers(prefix, onPath, builtAt));
		for (const [id, text] of Object.entries(referenceStateTexts(prefix, onPath, builtAt))) {
			if (stored[id] !== text) differ.push(`${id} after ${length} entries`);
		}
	}
	expect(differ).toEqual([]);
}, 60_000);

const steppedIds: SessionReducer<{ ids: string[] }, string[]> = {
	id: "fixture.stepped-ids",
	version: 1,
	scope: "file",
	retains: "the id of each entry it was stepped over",
	init: () => ({ ids: [] }),
	step(state, entry) {
		state.ids.push(entry.id);
	},
	read: state => state.ids,
	validate: (state): state is { ids: string[] } => isRecord(state) && Array.isArray(state.ids),
};

function steppedWith(entries: readonly SessionEntry[], reads: readonly string[]): string[] {
	registerSessionReducer(steppedIds, { reads } as SessionReducerOptions);
	const snapshot = foldSessionReducers(entries, new Set(entries.map(entry => entry.id)), 0);
	const state = decodeReducerState(snapshot, steppedIds.id);
	if (!steppedIds.validate(state)) throw new Error("Invalid state of fixture.stepped-ids");
	return state.ids;
}

/** Interleaved kinds expose concatenation errors; distinct custom types expose whole-type list expansion. */
function manyKindsEntries(): readonly SessionEntry[] {
	const session = SessionManager.inMemory();
	session.appendModelChange("anthropic/claude-sonnet-4-5");
	for (let at = 0; at < 40; at++) {
		if (at % 8 === 0) session.appendMessage({ role: "user", content: `prompt ${at}`, timestamp: at });
		session.appendCustomMessageEntry(`notice-${at}`, `notice ${at}`, false);
		session.appendCustomEntry(`note:${at % 3}`, { at });
	}
	return session.getEntries();
}

it("steps an entry once where a reducer reads its type and one of its custom types", () => {
	const entries = manyKindsEntries();
	expect(steppedWith(entries, ["custom_message", "custom_message:notice-3"])).toEqual(
		entries.filter(entry => entry.type === "custom_message").map(entry => entry.id),
	);
});

it("steps the custom messages of forty types and the user prompts among them in file order", () => {
	const entries = manyKindsEntries();
	expect(steppedWith(entries, ["message:user", "custom_message"])).toEqual(
		entries
			.filter(
				entry => entry.type === "custom_message" || (entry.type === "message" && entry.message.role === "user"),
			)
			.map(entry => entry.id),
	);
});

it("merges one index list for each kind a reducer reads, however many custom types the session holds", () => {
	const { entryKindIndex, readLists } = reducerRegistry as {
		entryKindIndex?(entries: readonly SessionEntry[]): object;
		readLists?(index: object, reads: readonly string[]): readonly (readonly number[])[];
	};
	const index = entryKindIndex!(manyKindsEntries());
	expect(readLists!(index, ["custom_message"])).toHaveLength(1);
	expect(
		readLists!(index, ["custom_message", "custom_message:notice-3", "message:user", "custom:absent"]),
	).toHaveLength(2);
});

it("reads a custom type that holds a colon whole", () => {
	const entries = manyKindsEntries();
	expect(steppedWith(entries, ["custom:note:1"])).toEqual(
		entries.filter(entry => entry.type === "custom" && entry.customType === "note:1").map(entry => entry.id),
	);
});

it("steps no entry for a kind the session lacks, for empty reads or over an empty session", () => {
	const entries = manyKindsEntries();
	expect(steppedWith(entries, ["model_change", "custom:absent", "branch_summary"])).toEqual(
		entries.filter(entry => entry.type === "model_change").map(entry => entry.id),
	);
	expect(steppedWith(entries, [])).toEqual([]);
	expect(steppedWith([], ["custom_message"])).toEqual([]);
});
