/**
 * `core.turn-persistence` answers the session's persisted-message checks from its loaded window. They run as a turn
 * persists its messages and as the leaf moves, so a read must not touch the window's entries: an entry before a
 * compaction's cut is cold, and every read of a cold entry's `message` runs its accessor. A fold may read each entry
 * once. Nor may the window hold more of a cold message than its entry does: a message that is no extensible object gets
 * no shell, and a cold entry reads it back whole on every read. The window's form is the reducer's own: whatever it
 * holds, every read and every stored state must be what the reducer folded over whole entries gives.
 */
import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { convertToColdEntry, isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import { ColdEntryStore } from "@oh-my-pi/pi-coding-agent/session/cold-entry-store";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { pastReducerBound } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import {
	sameMessageContent,
	sessionMessagePersistenceKey,
	turnPersistenceReducer,
} from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { stringifyDeepJson, TempDir } from "@oh-my-pi/pi-utils";

type Query = { readonly key: string } | { readonly message: AgentMessage } | { readonly cutEntryId: string | null };
type Answer = { present: boolean; beforeCut: number | null };

interface WholeEntryState {
	keys: string;
	contents: string;
	pending: SessionEntry[];
	bounded: boolean;
	beforeCut: number | null;
}

const FILTER_BYTES = 4 * 1024;

function filterBits(filter: Uint8Array, value: string, write: boolean): boolean {
	const h1 = Bun.hash.murmur32v3(value, 0);
	const h2 = Bun.hash.murmur32v3(value, 1);
	for (let n = 0; n < 7; n++) {
		const bit = (h1 + n * h2) % (FILTER_BYTES * 8);
		const byte = bit >>> 3;
		const mask = 1 << (bit & 7);
		if (write) filter[byte] = filter[byte]! | mask;
		else if ((filter[byte]! & mask) === 0) return false;
	}
	return true;
}

function contentOf(message: AgentMessage): string | undefined {
	const raw = message.role === "fileMention" ? message.files : "content" in message ? message.content : undefined;
	if (raw === undefined) return undefined;
	const key = sessionMessagePersistenceKey(message);
	if (key === undefined) return undefined;
	return `${key}\0${JSON.stringify(raw)}\0${message.role === "assistant" ? (message.errorMessage ?? "") : ""}`;
}

/**
 * The persistence reducer folded over whole entries, its window the entries themselves: the plain reading of the
 * reducer's contract, which the reducer must answer the same as on every input.
 */
const wholeEntryReducer = {
	init(): WholeEntryState {
		const { keys, contents } = turnPersistenceReducer.init();
		return { keys, contents, pending: [], bounded: false, beforeCut: null };
	},
	step(state: WholeEntryState, entry: SessionEntry): void {
		state.pending.push(entry);
	},
	bound(state: WholeEntryState): WholeEntryState {
		const keys = Buffer.from(state.keys, "base64");
		const contents = Buffer.from(state.contents, "base64");
		for (const entry of state.pending) {
			if (entry.type !== "message") continue;
			const time = entry.message.timestamp;
			if (Number.isFinite(time)) state.beforeCut = Math.max(state.beforeCut ?? time, time);
			const key = sessionMessagePersistenceKey(entry.message);
			if (key !== undefined) filterBits(keys, key, true);
			const content = contentOf(entry.message);
			if (content !== undefined) filterBits(contents, content, true);
		}
		return {
			keys: keys.toString("base64"),
			contents: contents.toString("base64"),
			pending: [],
			bounded: true,
			beforeCut: state.beforeCut,
		};
	},
	read(state: WholeEntryState, query: Query): Answer {
		if ("cutEntryId" in query) {
			if (query.cutEntryId === null) return { present: false, beforeCut: null };
			const cut = state.pending.findIndex(entry => entry.id === query.cutEntryId);
			if (cut === -1) throw pastReducerBound(turnPersistenceReducer, "the persistence window starts before the cut");
			let beforeCut = state.beforeCut;
			for (let index = 0; index < cut; index++) {
				const entry = state.pending[index]!;
				if (entry.type === "message" && Number.isFinite(entry.message.timestamp)) {
					beforeCut = Math.max(beforeCut ?? entry.message.timestamp, entry.message.timestamp);
				}
			}
			return { present: false, beforeCut };
		}
		const key = "key" in query ? query.key : sessionMessagePersistenceKey(query.message);
		if (key === undefined) return { present: false, beforeCut: null };
		for (let index = state.pending.length - 1; index >= 0; index--) {
			const entry = state.pending[index]!;
			if (entry.type !== "message" || sessionMessagePersistenceKey(entry.message) !== key) continue;
			if (
				"key" in query ||
				(sameMessageContent(entry.message, query.message) &&
					(entry.message.role !== "assistant" ||
						query.message.role !== "assistant" ||
						entry.message.errorMessage === query.message.errorMessage))
			)
				return { present: true, beforeCut: null };
		}
		if (!state.bounded) return { present: false, beforeCut: null };
		const content = "message" in query ? contentOf(query.message) : undefined;
		const keys = Buffer.from(state.keys, "base64");
		const possiblyOlder =
			"key" in query
				? filterBits(keys, key, false)
				: content !== undefined &&
					filterBits(keys, key, false) &&
					filterBits(Buffer.from(state.contents, "base64"), content, false);
		if (possiblyOlder)
			throw pastReducerBound(turnPersistenceReducer, "an older message may match this persistence query");
		return { present: false, beforeCut: null };
	},
};

/** A read's answer, or the message of the history error it throws. */
function outcome(read: () => Answer): { answer: Answer } | { error: string } {
	try {
		return { answer: read() };
	} catch (error) {
		if (!(error instanceof SessionHistoryNotLoadedError)) throw error;
		return { error: error.message };
	}
}

const USAGE = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(content: unknown[], timestamp: number, extra: Record<string, unknown> = {}): AgentMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "stop",
		usage: USAGE,
		timestamp,
		...extra,
	} as unknown as AgentMessage;
}

function messageEntry(id: string, parentId: string | null, message: AgentMessage): SessionEntry {
	return { type: "message", id, parentId, timestamp: "2026-12-25T00:00:00.000Z", message } as SessionEntry;
}

function markerEntry(id: string, parentId: string | null): SessionEntry {
	return {
		type: "custom",
		customType: "probe-marker",
		id,
		parentId,
		timestamp: "2026-12-25T00:00:00.000Z",
		data: { at: id },
	} as SessionEntry;
}

/** `turns` tool-using turns: a prompt, a call, a marker entry, its result and an answer each. */
function turnEntries(turns: number): SessionEntry[] {
	const entries: SessionEntry[] = [];
	const add = (message: AgentMessage | undefined): void => {
		const id = entries.length.toString(16).padStart(8, "0");
		const parentId = entries.at(-1)?.id ?? null;
		entries.push(message ? messageEntry(id, parentId, message) : markerEntry(id, parentId));
	};
	for (let turn = 0; turn < turns; turn++) {
		const at = 1_000_000 + turn * 10;
		const call = { type: "toolCall", id: `call-${turn}`, name: "read", arguments: { path: `f${turn}` } };
		const result = {
			role: "toolResult",
			toolCallId: `call-${turn}`,
			toolName: "read",
			content: [{ type: "text", text: `result ${turn}` }],
			isError: false,
			timestamp: at + 2,
		} as AgentMessage;
		add({ role: "user", content: `request ${turn}`, timestamp: at });
		add(assistant([call], at + 1, { stopReason: "toolUse" }));
		add(undefined);
		add(result);
		add(assistant([{ type: "text", text: `answer ${turn}` }], at + 3));
	}
	return entries;
}

/** The message of a message entry, read before the entry goes cold. */
function messageOf(entry: SessionEntry): AgentMessage {
	if (entry.type !== "message") throw new Error(`${entry.id} is not a message entry`);
	return entry.message;
}

/** Resolves once the event loop has run the tasks queued before it; a weak reference made earlier can then clear. */
async function nextTask(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	await promise;
}

/**
 * A window over two entries whose large messages are frozen, so a cold entry keeps no shell of them: one folded while
 * whole and turned cold after, one turned cold before its fold. Gives weak references to the message object each
 * entry gave the fold, and the messages' keys.
 */
function foldShellLess(store: ColdEntryStore) {
	const message = (timestamp: number): AgentMessage => {
		const content = `${timestamp} ${"x".repeat(256 * 1024)}`;
		return Object.freeze({ role: "user", content, timestamp }) as unknown as AgentMessage;
	};
	const whole = messageEntry("before-cold", null, message(10));
	const cold = messageEntry("after-cold", "before-cold", message(20));
	const keys = [sessionMessagePersistenceKey(messageOf(whole))!, sessionMessagePersistenceKey(messageOf(cold))!];
	expect(convertToColdEntry(cold, () => store)).toBe(true);
	const state = turnPersistenceReducer.init();
	const given = [new WeakRef<object>(messageOf(whole))];
	turnPersistenceReducer.step(state, whole, { onPath: true });
	turnPersistenceReducer.step(state, cold, { onPath: true });
	// The store gives the same frozen record while it caches it, so this is the object the fold was given.
	given.push(new WeakRef<object>(messageOf(cold)));
	expect(convertToColdEntry(whole, () => store)).toBe(true);
	return { state, given, keys };
}

describe("core.turn-persistence's loaded window", () => {
	// If this regresses, every persisted-message check of an idle turn runs the cold-entry accessor of each message
	// entry its window holds before a compaction's cut, and a long session's turns spend their time there.
	it("answers a turn's persistence reads without reading a cold entry's message", () => {
		const entries = turnEntries(240);
		const cut = 1_100;
		const oldRequest = messageOf(entries[5]!);
		const newestAnswer = messageOf(entries.at(-1)!);
		const fresh: AgentMessage = { role: "user", content: "not on the branch", timestamp: 900_000 };
		const queries: Query[] = [
			{ cutEntryId: entries[cut]!.id },
			{ message: newestAnswer },
			{ key: sessionMessagePersistenceKey(oldRequest)! },
			{ message: fresh },
		];
		using dir = TempDir.createSync("@omp-turn-persistence-window-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			let touches = 0;
			const coldMessages = new Set<SessionEntry>();
			for (const entry of entries.slice(0, cut)) {
				if (entry.type !== "message") continue;
				expect(convertToColdEntry(entry, () => store)).toBe(true);
				const cold = Object.getOwnPropertyDescriptor(entry, "message")!;
				Object.defineProperty(entry, "message", {
					...cold,
					get(this: SessionEntry): unknown {
						touches++;
						return cold.get!.call(this);
					},
				});
				coldMessages.add(entry);
			}
			expect(coldMessages.size).toBe(880);
			expect([...coldMessages].every(isColdEntry)).toBe(true);

			const compact = turnPersistenceReducer.init();
			const whole = wholeEntryReducer.init();
			touches = 0;
			for (const entry of entries) turnPersistenceReducer.step(compact, entry, { onPath: true });
			const foldTouches = touches;
			for (const entry of entries) wholeEntryReducer.step(whole, entry);

			touches = 0;
			const compactAnswers = queries.map(query => outcome(() => turnPersistenceReducer.read(compact, 0, query)));
			const readTouches = touches;
			touches = 0;
			const wholeAnswers = queries.map(query => outcome(() => wholeEntryReducer.read(whole, query)));
			const wholeReadTouches = touches;
			const counts = { coldMessages: coldMessages.size, foldTouches, readTouches, wholeReadTouches };
			console.log(`TURN_PERSISTENCE_READ_TOUCHES ${JSON.stringify(counts)}`);

			expect(compactAnswers).toEqual(wholeAnswers);
			const present = compactAnswers.map(answer => "answer" in answer && answer.answer.present);
			expect(present).toEqual([false, true, true, false]);
			// The control: the same reads over the entries themselves run the accessor of every cold message entry
			// before the cut, the counter seeing each.
			expect(wholeReadTouches, JSON.stringify(counts)).toBeGreaterThanOrEqual(coldMessages.size);
			expect(readTouches, JSON.stringify(counts)).toBe(0);
			expect(foldTouches, JSON.stringify(counts)).toBeLessThanOrEqual(coldMessages.size);
		} finally {
			store.close();
		}
	});

	// If this regresses, the window holds the whole body of each message whose cold entry keeps no shell of it, for as
	// long as the window lives: the object the entry gave before it went cold, or the whole record it read back after.
	it("holds no body of a message a cold entry keeps no shell of, folded before or after it went cold", async () => {
		using dir = TempDir.createSync("@omp-turn-persistence-shell-less-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const { state, given, keys } = foldShellLess(store);
			// Eight other records read push the window's records out of the store's cache of the records it read last.
			const materialized = store.materializations;
			let read = 0;
			for (const filler of turnEntries(4).filter(entry => entry.type === "message")) {
				expect(convertToColdEntry(filler, () => store)).toBe(true);
				const message = messageOf(filler);
				read += JSON.stringify("content" in message ? message.content : null).length;
			}
			expect(store.materializations - materialized, `${read} characters read`).toBeGreaterThanOrEqual(8);
			for (let round = 0; round < 4 && given.some(ref => ref.deref() !== undefined); round++) {
				await nextTask();
				Bun.gc(true);
			}
			expect(given.map(ref => ref.deref() === undefined)).toEqual([true, true]);
			// The window still reads both messages, from their entries.
			for (const key of keys) expect(turnPersistenceReducer.read(state, 0, { key }).present).toBe(true);
		} finally {
			store.close();
		}
	});

	// If this regresses, a persistence check answers present for a message the branch lacks (and the turn's message
	// is never written), absent for one it holds (and it is written twice), or a different newest time before the cut;
	// or a compaction stores a state that records written before read differently.
	it("answers every read and stores every state as the reducer over whole entries does, on generated windows", () => {
		for (let seed = 1; seed <= 300; seed++) {
			const rand = mulberry32(seed);
			const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
			const entries: SessionEntry[] = [];
			const count = 2 + Math.floor(rand() * 40);
			for (let index = 0; index < count; index++) {
				// A repeated id, which no branch holds, still finds its first place as a scan from the start does.
				const id = index > 0 && rand() < 0.03 ? entries[Math.floor(rand() * index)]!.id : `e${seed}-${index}`;
				const parentId = entries.at(-1)?.id ?? null;
				entries.push(rand() < 0.25 ? markerEntry(id, parentId) : messageEntry(id, parentId, generated(pick)));
			}

			let compact = turnPersistenceReducer.init();
			let whole = wholeEntryReducer.init();
			let start = 0;
			if (rand() < 0.5) {
				start = Math.floor(rand() * entries.length);
				for (const entry of entries.slice(0, start)) {
					turnPersistenceReducer.step(compact, entry, { onPath: true });
					wholeEntryReducer.step(whole, entry);
				}
				const stored = stringifyDeepJson(turnPersistenceReducer.bound!(compact, 0))!;
				expect(stored, `seed ${seed}`).toBe(stringifyDeepJson(wholeEntryReducer.bound(whole))!);
				compact = JSON.parse(stored);
				whole = JSON.parse(stored);
				expect(turnPersistenceReducer.validate(compact)).toBe(true);
			}
			const middle = start + Math.floor(rand() * (entries.length - start + 1));
			for (const chunk of [entries.slice(start, middle), entries.slice(middle)]) {
				for (const entry of chunk) {
					turnPersistenceReducer.step(compact, entry, { onPath: true });
					wholeEntryReducer.step(whole, entry);
				}
				if (rand() < 0.2) compact = structuredClone(compact);
				else if (rand() < 0.25) {
					// A live window through JSON, as a state's text is read back: the reference goes the same way.
					compact = JSON.parse(stringifyDeepJson(compact)!);
					whole = JSON.parse(stringifyDeepJson(whole)!);
					expect(turnPersistenceReducer.validate(compact), `seed ${seed}`).toBe(true);
				}
				for (const query of generatedQueries(entries, pick)) {
					const compactAnswer = outcome(() => turnPersistenceReducer.read(compact, 0, query));
					const wholeAnswer = outcome(() => wholeEntryReducer.read(whole, query));
					expect(compactAnswer, `seed ${seed}: ${JSON.stringify(query)}`).toEqual(wholeAnswer);
				}
			}
			const storedAtEnd = stringifyDeepJson(turnPersistenceReducer.bound!(compact, 0));
			expect(storedAtEnd, `seed ${seed}`).toBe(stringifyDeepJson(wholeEntryReducer.bound(whole)));
		}
	});
});

function mulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
}

type Picker = <T>(items: readonly T[]) => T;

/** Few times and texts, so keys and contents collide; times that are not finite numbers too. */
const TIMES = [10, 10, 20, 30, Number.NaN, Number.POSITIVE_INFINITY, undefined] as const;
const TEXTS = ["alpha", "beta", "alpha beta"] as const;
const ROLES = ["user", "developer", "assistant", "toolResult", "fileMention", "custom", "bashExecution"] as const;

function generated(pick: Picker): AgentMessage {
	const timestamp = pick(TIMES);
	const text = pick(TEXTS);
	const role = pick(ROLES);
	let message: Record<string, unknown>;
	switch (role) {
		case "user":
			message = { role: "user", content: text, attribution: pick(["user", "agent", undefined]) };
			break;
		case "developer":
			message = { role: "developer", content: [{ type: "text", text }] };
			break;
		case "assistant":
			message = {
				role: "assistant",
				content: [{ type: "text", text }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				responseId: pick(["resp-1", undefined]),
				stopReason: pick(["stop", "error"]),
				errorMessage: pick([undefined, "boom", "other failure"]),
				usage: USAGE,
			};
			break;
		case "toolResult":
			message = {
				role: "toolResult",
				toolCallId: pick(["call-1", "call-2"]),
				toolName: "read",
				content: [{ type: "text", text }],
				isError: false,
			};
			break;
		case "fileMention":
			message = { role: "fileMention", files: [{ path: pick(["a.ts", "b.ts"]), content: text }] };
			break;
		case "custom":
			message = { role: "custom", customType: "note", content: text, display: true };
			break;
		case "bashExecution":
			message = { role: "bashExecution", command: text, output: "", exitCode: 0 };
			break;
	}
	const generatedMessage = { ...message, timestamp };
	// A frozen message would get no shell, so the window holds its entry in its place.
	if (pick([false, false, false, true])) Object.freeze(generatedMessage);
	return generatedMessage as unknown as AgentMessage;
}

/** Every id and message of `entries` as a query, a same-key variant of each message, and ids and keys none holds. */
function generatedQueries(entries: readonly SessionEntry[], pick: Picker): Query[] {
	const queries: Query[] = [{ cutEntryId: null }, { cutEntryId: "missing" }, { key: "user:10:missing" }];
	for (const entry of entries) {
		queries.push({ cutEntryId: entry.id });
		if (entry.type !== "message") continue;
		const message = entry.message;
		queries.push({ message });
		const key = sessionMessagePersistenceKey(message);
		if (key !== undefined) queries.push({ key });
		const variant: Record<string, unknown> = { ...message };
		const changesError = message.role === "assistant" && pick([true, false]);
		if (changesError) variant.errorMessage = pick([undefined, "boom", "changed"]);
		else if (message.role === "fileMention") variant.files = [{ path: "a.ts", content: pick(TEXTS) }];
		else variant.content = [{ type: "text", text: pick(TEXTS) }];
		queries.push({ message: variant as unknown as AgentMessage });
	}
	queries.push({ message: generated(pick) });
	return queries;
}
