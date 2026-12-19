/**
 * `core.usage` keeps the origins its totals counted, numbered in the order it counted them, and a record stores the
 * newest two buckets of them packed (`packOrigins` in session-usage.ts): each bucket decodes to the same origins, the
 * same set packs to the same bytes whatever order it was counted in, and the usage totals of a partial resume on file
 * storage, SQLite and PostgreSQL equal a full open's for each way a later copy names an origin before the cut. Each
 * session gives that origin the smallest id an entry can have ({@link ORIGIN}), so a set that loses its smallest id
 * counts the copy a second time.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolCall, Usage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionSendQueue } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-queue";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import {
	cfgCompactionEnabled,
	cfgCompactionMethodOrder,
	cfgContextPromotionEnabled,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { readResumeRecord } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import type { CompactionEntry, FileEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	decodeReducerState,
	encodeReducerState,
	readSessionReducer,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	entryUsage,
	type PackedOriginBuckets,
	packOrigins,
	USAGE_EVICTED_BITS,
	USAGE_ORIGIN_BUCKET,
	USAGE_ORIGIN_STORED_BYTES,
	unpackOrigins,
	usageReducer,
} from "@oh-my-pi/pi-coding-agent/session/session-usage";
import { parseJsonlLenient, TempDir } from "@oh-my-pi/pi-utils";
import { installMemoryTranscript, MEMORY_STORES, memoryWindowStore } from "../helpers/memory-window-store";
import { recordTail } from "./reducer-readers";
import { openFullReference } from "./resume-tail-fixture";

/** Entries that precede every cut: a resume reads a session of 1 MiB or more from its newest cut on. */
const PADDING = "test.usage-origins-padding";
registerCarryRule(PADDING, "none");
/** The id each session gives the origin that a copy after its cut names: the smallest an entry id can be. */
const ORIGIN = "00000000";
const MODEL = "claude-sonnet-4-5";
const STORES = MEMORY_STORES.filter(({ kind }) => kind === "file" || kind === "sqlite" || kind === "postgres");
const requireAllStores = process.env.OMP_TEST_MEMORY_REQUIRE_ALL_STORES === "1";
const cleanup: Array<() => unknown> = [];

let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;
beforeAll(async () => {
	authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("anthropic", "test-key");
	modelRegistry = new ModelRegistry(authStorage);
});
afterAll(() => authStorage?.close());
afterEach(async () => {
	vi.restoreAllMocks();
	for (const close of cleanup.splice(0).reverse()) await close();
});

/** Usage whose cost is a binary fraction, so totals in any grouping are exact. */
function usage(input: number, cost: number): Usage {
	return {
		input,
		output: 2,
		cacheRead: 1,
		cacheWrite: 0,
		totalTokens: input + 3,
		cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
	};
}

/** Message times that differ, as a live session's do: recovery finds a reply's entry by its time. */
let clock = Date.now();

function user(text: string) {
	return { role: "user" as const, content: text, timestamp: ++clock };
}

function reply(text: string, cost: number, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: MODEL,
		usage: usage(10, cost),
		stopReason: "stop",
		timestamp: ++clock,
		...overrides,
	};
}

/** A side call's usage row of `cost`, by id, on no branch: what `usageReducer` counts of it. */
function usageRow(id: string, cost: number): SessionEntry {
	return {
		type: "model_usage",
		id,
		parentId: null,
		timestamp: new Date(clock).toISOString(),
		purpose: "side",
		api: "anthropic-messages",
		provider: "anthropic",
		model: MODEL,
		usage: usage(1, cost),
		stopReason: "stop",
	};
}

/** Entry ids as `generateId` mints them: 8 hex digits of a random UUID, `count` different ones. */
function randomIds(count: number): string[] {
	const ids = new Set<string>();
	while (ids.size < count) ids.add(crypto.randomUUID().slice(-8));
	return [...ids];
}

/** Runs `append` with the next entry id minted as {@link ORIGIN}, and checks that the entry it appended has it. */
function asOrigin(append: () => string | undefined): string {
	const mint = crypto.randomUUID.bind(crypto);
	let pending = true;
	const minted = spyOn(crypto, "randomUUID").mockImplementation(() => {
		if (!pending) return mint();
		pending = false;
		return `00000000-0000-4000-8000-0000${ORIGIN}` as `${string}-${string}-${string}-${string}-${string}`;
	});
	try {
		expect(append()).toBe(ORIGIN);
		return ORIGIN;
	} finally {
		minted.mockRestore();
	}
}

function pad(manager: SessionManager): void {
	for (let index = 0; index < 4; index++) manager.appendCustomEntry(PADDING, { value: "x".repeat(400_000) });
}

/** A kept request and a compaction that keeps from it: the cut every session but the fork resumes from. */
function compact(manager: SessionManager): void {
	const kept = manager.appendMessage(user("kept"));
	manager.appendCompaction("summary", undefined, kept, 100);
}

function entryOf(manager: SessionManager, id: string): SessionEntry {
	const entry = manager.getEntry(id);
	if (!entry) throw new Error(`Expected entry ${id}`);
	return entry;
}

interface Written {
	readonly dir: TempDir;
	readonly file: string;
	readonly bytes: Uint8Array;
	/** The cost a full open's totals give: each origin's usage once. */
	readonly cost: number;
}

function sessionDir(): TempDir {
	const dir = TempDir.createSync("@omp-usage-origins-");
	cleanup.push(() => dir.remove());
	return dir;
}

/** The session `build` writes on file storage after a model change, as its file holds it once closed. */
async function written(build: (manager: SessionManager) => number | Promise<number>): Promise<Written> {
	const dir = sessionDir();
	const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	manager.appendModelChange(`anthropic/${MODEL}`);
	const cost = await build(manager);
	await manager.flush();
	// A fork moves the manager to the file of its own.
	const file = manager.getSessionFile()!;
	await manager.close();
	return { dir, file, bytes: await Bun.file(file).bytes(), cost };
}

/** An agent session over `manager` that recovers a cut-off reply by dropping it: no promotion, a compaction method. */
function liveSession(manager: SessionManager): AgentSession {
	const bundled = getBundledModel("anthropic", MODEL);
	if (!bundled) throw new Error(`Expected the built-in anthropic/${MODEL} model`);
	const extensionRunner = {
		initialize: () => {},
		onError: () => {},
		hasHandlers: () => false,
		hasHandlersThatMaySwitchModel: () => false,
		hasSessionApproval: () => false,
		emit: async () => undefined,
		emitError: () => {},
		emitBeforeAgentStart: async () => undefined,
		emitResourcesDiscover: async () => ({ skillPaths: [], promptPaths: [], themePaths: [] }),
		sends: new ExtensionSendQueue(),
	};
	const session = new AgentSession({
		agent: new Agent({
			initialState: {
				model: { ...bundled, contextWindow: 200_000, maxTokens: 64_000 },
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
		}),
		sessionManager: manager,
		settings: Settings.isolated({}),
		modelRegistry,
		extensionRunner: extensionRunner as never,
	});
	cfgCompactionEnabled.set(session.settings, true);
	cfgCompactionMethodOrder.set(session.settings, ["shake"]);
	cfgContextPromotionEnabled.set(session.settings, false);
	return session;
}

/**
 * Branch B ends in a reply of the session's model that the output cap cut off with nothing written, and a side call's
 * usage row after it; a compaction on branch A holds both in its record. After the cut, a navigation to B and a
 * prompt: the recovery at the prompt's start drops B's reply and copies the row after it onto B. Then back to A.
 */
async function navigationSession(): Promise<Written> {
	const dir = sessionDir();
	const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	manager.appendModelChange(`anthropic/${MODEL}`);
	pad(manager);
	const root = manager.appendMessage(user("start"));
	manager.appendMessage(reply("on A", 0.25));
	manager.appendMessage(user("go on, A"));
	const aTip = manager.appendMessage(reply("still on A", 0.5));
	manager.branch(root);
	manager.appendMessage(user("on B"));
	const cutOff = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: usage(0, 0).cost };
	manager.appendMessage(reply("", 0, { content: [], stopReason: "length", usage: cutOff }));
	const row = asOrigin(() =>
		manager.appendModelUsage(
			{
				purpose: "side",
				api: "anthropic-messages",
				provider: "anthropic",
				model: MODEL,
				usage: usage(7, 0.125),
				stopReason: "stop",
			},
			{ sessionId: manager.getSessionId(), parentId: manager.getLeafId() },
		),
	);
	manager.branch(aTip);
	compact(manager);
	const aEnd = manager.appendMessage(reply("after the cut", 1));
	await manager.flush();
	const file = manager.getSessionFile()!;
	const session = liveSession(manager);
	vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
	vi.spyOn(session.agent, "continue").mockResolvedValue();
	try {
		await session.navigateTree(row, { summarize: false });
		await session.prompt("go on, B");
		await session.waitForIdle();
		await session.navigateTree(aEnd, { summarize: false });
		// A request on A after the navigation back, so that a reopen's leaf is on A.
		manager.appendMessage(user("back on A"));
	} finally {
		await session.dispose();
	}
	const bytes = await Bun.file(file).bytes();
	const entries = parseJsonlLenient<FileEntry>(new TextDecoder().decode(bytes)).filter(
		(entry): entry is SessionEntry => entry.type !== "session",
	);
	const cut = entries.findIndex(entry => entry.type === "compaction");
	// The recovery ran: one copy of the row, after the cut.
	expect(entries.filter(entry => entry.copyOf === row).map(entry => entries.indexOf(entry) > cut)).toEqual([true]);
	return { dir, file, bytes, cost: 0.25 + 0.5 + 0.125 + 1 };
}

const SESSIONS: ReadonlyArray<readonly [string, () => Promise<Written>]> = [
	[
		"the recovery at a prompt's start after a navigation to a cut-off branch, and the navigation back",
		navigationSession,
	],
	[
		"an embedder's copy of an entry before the cut",
		() =>
			written(manager => {
				pad(manager);
				manager.appendMessage(user("first"));
				const original = asOrigin(() => manager.appendMessage(reply("first answer", 0.25)));
				manager.appendMessage(user("second"));
				manager.appendMessage(reply("second answer", 0.5));
				compact(manager);
				manager.appendMessage(reply("after the cut", 1));
				// An SDK embedder holds the whole manager and copies an entry of any age.
				manager.appendEntryCopies([entryOf(manager, original)]);
				manager.appendMessage(user("after the copy"));
				return 0.25 + 0.5 + 1;
			}),
	],
	[
		"a fork without the originals, with copies before and after the cut",
		() =>
			written(async manager => {
				const first = manager.appendMessage(user("first"));
				const absent = asOrigin(() => manager.appendMessage(reply("dropped", 0.25)));
				// A recovery drops the reply and copies it onto the new branch.
				manager.branch(first);
				manager.appendEntryCopies([entryOf(manager, absent)]);
				pad(manager);
				const second = manager.appendMessage(user("second"));
				const dropped = manager.appendMessage(reply("dropped again", 0.5));
				manager.branch(second);
				manager.appendEntryCopies([entryOf(manager, dropped)]);
				manager.appendMessage(user("third"));
				// The branch goes to a session of its own, with both copies and neither original.
				await manager.flush();
				manager.createBranchedSession(manager.getLeafId()!);
				const copies = manager.getBranch().filter(entry => entry.copyOf !== undefined);
				expect(copies.map(entry => entry.copyOf)).toEqual([absent, dropped]);
				expect([manager.getEntry(absent), manager.getEntry(dropped)]).toEqual([undefined, undefined]);
				// The cut is at the second request: the first copy lies before it, the second after it.
				manager.appendCompaction("summary", undefined, second, 100);
				manager.appendMessage(reply("after the cut", 1));
				// Later copies of both name the originals the fork does not hold.
				manager.appendEntryCopies(copies);
				manager.appendMessage(user("after the copies"));
				return 0.25 + 0.5 + 1;
			}),
	],
	[
		"a copy after the cut that names an old original through a copy before it",
		() =>
			written(manager => {
				pad(manager);
				const first = manager.appendMessage(user("first"));
				const original = asOrigin(() => manager.appendMessage(reply("first answer", 0.25)));
				manager.branch(first);
				manager.appendEntryCopies([entryOf(manager, original)]);
				const copy = manager.getLeafId()!;
				manager.appendMessage(user("second"));
				manager.appendMessage(reply("second answer", 0.5));
				compact(manager);
				manager.appendMessage(reply("after the cut", 1));
				manager.appendEntryCopies([entryOf(manager, copy)]);
				manager.appendMessage(user("after the copy"));
				return 0.25 + 0.5 + 1;
			}),
	],
	[
		"a rewind that keeps an exploration reply from before the cut",
		() =>
			written(manager => {
				pad(manager);
				const checkpoint = manager.appendMessage(user("checkpoint"));
				manager.appendMessage(user("explore"));
				const read: ToolCall = {
					type: "toolCall",
					id: "toolu_read",
					name: "read",
					arguments: { path: "notes.md" },
				};
				const rewind: ToolCall = { type: "toolCall", id: "toolu_rewind", name: "rewind", arguments: {} };
				const exploration = asOrigin(() =>
					manager.appendMessage(reply("exploring", 0.25, { content: [read, rewind], stopReason: "toolUse" })),
				);
				const readResult = manager.appendMessage({
					role: "toolResult",
					toolCallId: read.id,
					toolName: "read",
					content: [{ type: "text", text: "the notes" }],
					isError: false,
					timestamp: ++clock,
				});
				manager.appendMessage(reply("more exploring", 0.5));
				compact(manager);
				const explored = manager.appendMessage(reply("after the cut", 1));
				// The rewind goes back to the checkpoint with its report and keeps the exploration reply's sibling call
				// and its result, as `AgentSession`'s rewind copies them.
				manager.branchWithSummary(checkpoint, "found it", { startedAt: clock });
				const entry = entryOf(manager, exploration);
				if (entry.type !== "message" || entry.message.role !== "assistant") throw new Error("Expected the reply");
				manager.appendEntryCopies([{ ...entry, message: { ...entry.message, content: [read] } }]);
				manager.appendEntryCopies([entryOf(manager, readResult)]);
				// Back on the exploration branch, whose compaction a resume starts from.
				manager.branch(explored);
				manager.appendMessage(user("back on the exploration branch"));
				return 0.25 + 0.5 + 1;
			}),
	],
	[
		"a copy of a copy, both after the cut",
		() =>
			written(manager => {
				pad(manager);
				manager.appendMessage(user("first"));
				const original = asOrigin(() => manager.appendMessage(reply("first answer", 0.25)));
				manager.appendMessage(user("second"));
				manager.appendMessage(reply("second answer", 0.5));
				compact(manager);
				manager.appendMessage(reply("after the cut", 1));
				manager.appendEntryCopies([entryOf(manager, original)]);
				manager.appendEntryCopies([entryOf(manager, manager.getLeafId()!)]);
				manager.appendMessage(user("after the copies"));
				return 0.25 + 0.5 + 1;
			}),
	],
	[
		"a branch switch that copies a side branch's reply after the cut",
		() =>
			written(manager => {
				pad(manager);
				const root = manager.appendMessage(user("start"));
				const main = manager.appendMessage(reply("on the main branch", 0.25));
				manager.branch(root);
				manager.appendMessage(user("on the side branch"));
				const side = asOrigin(() => manager.appendMessage(reply("side answer", 0.5)));
				manager.branch(main);
				compact(manager);
				const mainEnd = manager.appendMessage(reply("after the cut", 1));
				manager.branch(side);
				manager.appendEntryCopies([entryOf(manager, side)]);
				manager.branch(mainEnd);
				manager.appendMessage(user("back on the main branch"));
				return 0.25 + 0.5 + 1;
			}),
	],
];

/** `data` opened from `kind` by its record, and a full open of the same bytes ({@link openFullReference}). */
async function openBoth(data: Written, kind: (typeof STORES)[number], bytes = data.bytes) {
	const store = await memoryWindowStore(kind.kind, kind.url);
	cleanup.push(() => store.close());
	await installMemoryTranscript(store, bytes);
	const opened = await SessionManager.open(store.target, undefined, store.storage, { suppressBreadcrumb: true });
	cleanup.push(() => opened.close());
	const full = await openFullReference(data.file, data.dir.path(), bytes);
	cleanup.push(() => full.close());
	return { opened, full };
}

describe("packed usage origins", () => {
	it("decode to the same origins, and the same set packs to the same bytes in any order it was counted", () => {
		const ids = [...randomIds(2_000), "00000000", "ffffffff", "ABCDEF12", "a1", "__proto__", "0123456789"];
		const packed = packOrigins(ids);
		expect(Object.keys(unpackOrigins(packed)!).sort()).toEqual([...new Set(ids)].sort());
		expect(JSON.stringify(packOrigins([...ids].reverse()))).toBe(JSON.stringify(packed));
		expect(JSON.stringify(packOrigins([...ids, ...ids.slice(0, 10)]))).toBe(JSON.stringify(packed));
		for (const one of [[], ["ffffffff"], ["00000000"], ["x"]]) {
			expect(Object.keys(unpackOrigins(packOrigins(one))!)).toEqual(one);
		}
		// The state a record stores: the same origins counted in two orders give the same bytes.
		const stored = (order: readonly string[]) => {
			const state = usageReducer.init();
			for (const id of order) usageReducer.step(state, usageRow(id, 0.125), { onPath: false });
			return encodeReducerState(usageReducer.bound!(state, 0));
		};
		const counted = randomIds(500);
		expect(stored([...counted].reverse())).toBe(stored(counted));
	});

	it("refuse bits and origins that packOrigins does not write, and so does the reducer's validation", () => {
		const packed = packOrigins(randomIds(100));
		const bytes = Buffer.from(packed.bits, "base64");
		expect(unpackOrigins({ ...packed, count: packed.count + 1 })).toBeUndefined();
		expect(unpackOrigins({ ...packed, bits: bytes.subarray(0, -3).toString("base64") })).toBeUndefined();
		const longer = Buffer.concat([bytes, Buffer.from([0])]).toString("base64");
		expect(unpackOrigins({ ...packed, bits: longer })).toBeUndefined();
		expect(unpackOrigins({ ...packed, other: ["b", "a"] })).toBeUndefined();
		expect(unpackOrigins({ ...packed, other: ["0000abcd"] })).toBeUndefined();
		const bounded = usageReducer.bound!(usageReducer.init(), 0);
		expect(usageReducer.validate(bounded)).toBe(true);
		const counted = usageReducer.init();
		for (const id of randomIds(100)) usageReducer.step(counted, usageRow(id, 0.125), { onPath: false });
		const stored = usageReducer.bound!(counted, 0);
		const { newer } = stored.origins as PackedOriginBuckets;
		expect(usageReducer.validate(stored)).toBe(true);
		expect(usageReducer.validate({ ...stored, origins: { older: newer, newer } })).toBe(false);
		expect(usageReducer.validate({ ...stored, origins: { older: newer, newer: packOrigins([]) } })).toBe(false);
		expect(
			usageReducer.validate({ ...stored, origins: { older: packOrigins([]), newer: packOrigins(randomIds(99)) } }),
		).toBe(false);
		expect(usageReducer.validate({ ...stored, counted: 101 })).toBe(false);
		// A filter of evicted origins only once a step evicted a bucket, and then of its own size.
		expect(
			usageReducer.validate({ ...stored, evicted: Buffer.alloc(USAGE_EVICTED_BITS / 8).toString("base64") }),
		).toBe(false);
		const evicting = usageReducer.init();
		for (const id of randomIds(2 * USAGE_ORIGIN_BUCKET)) {
			usageReducer.step(evicting, usageRow(id, 0.125), { onPath: false });
		}
		const evicted = usageReducer.bound!(evicting, 0);
		expect(usageReducer.validate(evicted)).toBe(true);
		expect(usageReducer.validate({ ...evicted, evicted: undefined })).toBe(false);
		expect(usageReducer.validate({ ...evicted, evicted: Buffer.alloc(16).toString("base64") })).toBe(false);
	});

	it("keep the newest two buckets, each origin in at most USAGE_ORIGIN_STORED_BYTES, at 10,000 origins", () => {
		const state = usageReducer.init();
		const ids = randomIds(10_000);
		for (const id of ids) usageReducer.step(state, usageRow(id, 0.125), { onPath: false });
		const bounded = usageReducer.bound!(state, 0);
		const { older, newer } = bounded.origins as PackedOriginBuckets;
		const newest = Math.floor(ids.length / USAGE_ORIGIN_BUCKET);
		expect(Object.keys(unpackOrigins(older)!).sort()).toEqual(
			ids.slice((newest - 1) * USAGE_ORIGIN_BUCKET, newest * USAGE_ORIGIN_BUCKET).sort(),
		);
		expect(Object.keys(unpackOrigins(newer)!).sort()).toEqual(ids.slice(newest * USAGE_ORIGIN_BUCKET).sort());
		const none = { older: packOrigins([]), newer: packOrigins([]) };
		const kept = ids.length - (newest - 1) * USAGE_ORIGIN_BUCKET;
		const stored = encodeReducerState(bounded).length - encodeReducerState({ ...bounded, origins: none }).length;
		console.log(`USAGE_ORIGINS ${JSON.stringify({ origins: ids.length, kept, stored, perOrigin: stored / kept })}`);
		expect(stored).toBeLessThanOrEqual(USAGE_ORIGIN_STORED_BYTES * kept);
	});

	it("fold on from a bounded state through a JSON round trip as from every entry, across the cut", () => {
		const ids = randomIds(200);
		const rows = ids.map((id, index) => usageRow(id, index % 2 === 0 ? 0.25 : 0.5));
		const copies = ids.slice(0, 50).map((id, index) => ({ ...usageRow(`c${index}`, 0.25), copyOf: id }));
		const before = rows.slice(0, 100);
		const after = [...rows.slice(100), ...copies];
		const whole = usageReducer.init();
		for (const entry of [...before, ...after]) usageReducer.step(whole, entry, { onPath: false });
		const first = usageReducer.init();
		for (const entry of before) usageReducer.step(first, entry, { onPath: false });
		const resumed = JSON.parse(JSON.stringify(usageReducer.bound!(first, 0)));
		expect(usageReducer.validate(resumed)).toBe(true);
		for (const entry of after) usageReducer.step(resumed, entry, { onPath: false });
		expect(usageReducer.read(resumed, 0, undefined).totals).toEqual(usageReducer.read(whole, 0, undefined).totals);
	});

	it("change the record's format: a version 2 record is refused, and a session holding every entry answers", () => {
		const session = SessionManager.inMemory();
		session.appendModelChange(`anthropic/${MODEL}`);
		session.appendMessage(user("first"));
		const original = session.appendMessage(reply("first answer", 0.25));
		const kept = session.appendMessage(user("kept"));
		const compaction = session.getEntry(session.appendCompaction("summary", undefined, kept, 100)) as CompactionEntry;
		session.appendEntryCopies([entryOf(session, original)]);
		expect(readResumeRecord(compaction, session.getSessionId())).toBeDefined();
		compaction.resume!.version = 2;
		expect(readResumeRecord(compaction, session.getSessionId())).toBeUndefined();
		const { tail, tailPath } = recordTail(session, compaction.id);
		expect(() =>
			readSessionReducer(usageReducer, tail, tailPath, Date.now(), undefined, session.getSessionId()),
		).toThrow(SessionHistoryNotLoadedError);
		expect(session.getUsageStatistics().cost).toBe(0.25);
	});
});

for (const kind of STORES) {
	const available = kind.kind !== "postgres" || kind.url !== undefined;
	describe.skipIf(!available && !requireAllStores)(`${kind.kind}: usage totals after a partial resume`, () => {
		for (const [name, session] of SESSIONS) {
			it(`equal a full open's for ${name}`, async () => {
				const data = await session();
				const { opened, full } = await openBoth(data, kind);
				expect(opened.isHistoryLoaded()).toBe(false);
				const totals = full.getUsageStatistics();
				expect(totals.cost).toBe(data.cost);
				expect(opened.getUsageStatistics()).toEqual(totals);
				expect(opened.isHistoryLoaded()).toBe(false);
				// The record the store gave back decodes to the origin of every usage entry before its cut.
				const compaction = full.getEntries().findLast(entry => entry.type === "compaction")!;
				const record = (opened.getEntry(compaction.id) as CompactionEntry | undefined)?.resume;
				if (!record) throw new Error("Expected the partial open to hold the compaction's record");
				const { origins } = decodeReducerState(record.reducers, usageReducer.id) as {
					origins: PackedOriginBuckets;
				};
				const all = full.getEntries();
				const before = all.slice(
					0,
					all.findIndex(entry => entry.id === record.cutEntryId),
				);
				const counted = new Set(before.flatMap(entry => (entryUsage(entry) ? [entry.copyOf ?? entry.id] : [])));
				expect(counted.has(ORIGIN)).toBe(true);
				expect(Object.keys(unpackOrigins(origins.older) ?? {})).toEqual([]);
				expect(Object.keys(unpackOrigins(origins.newer) ?? {}).sort()).toEqual([...counted].sort());
			}, 60_000);
		}

		it("refuse a version 2 record by its version alone: the session opens whole, with the same totals", async () => {
			const data = await SESSIONS[1]![1]();
			const text = new TextDecoder().decode(data.bytes);
			const older = text.replace('"resume":{"version":3,', '"resume":{"version":2,');
			expect(older).not.toBe(text);
			const { opened, full } = await openBoth(data, kind, new TextEncoder().encode(older));
			expect(opened.isHistoryLoaded()).toBe(true);
			expect(opened.getUsageStatistics()).toEqual(full.getUsageStatistics());
			expect(opened.getUsageStatistics().cost).toBe(data.cost);
		}, 60_000);
	});
}
