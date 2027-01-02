/**
 * A whole rewrite of a long session on a store that publishes later (`defersSyncPublish`: indexed storage, which SQL
 * storage builds on) lets the event loop turn while it works. The measure is not a clock time: it is the most entries
 * the rewrite handled between two turns of the event loop, as seen by a `setImmediate` chain that runs beside it. An
 * entry counts each time it is handled: its line taken by the store, its stored base noted after the publish, and its
 * note in the entry indexes built again. A turn of the event loop between two handled entries resets the count.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { registerSessionEntryIndex } from "@oh-my-pi/pi-coding-agent/session/session-entry-indexes";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type {
	SessionLine,
	SessionStorageWriteOptions,
	WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { StreamingMemoryBackend } from "../helpers/memory-session-backend";

/** Entries in the session: three times the most a rewrite may handle without a turn of the event loop. */
const ENTRIES = 60_000;
/** The most entries a rewrite may handle between two turns of the event loop. */
const MAX_ENTRIES_WITHOUT_A_TURN = 20_000;

/** Counts handled entries, and the most of them between two turns of the event loop while it runs. */
class TurnMeter {
	#handled = 0;
	#atLastTurn = 0;
	#most = 0;
	#running = false;
	/** Handled entries of each kind since the last turn, and of the turn gap that was the longest. */
	#kinds = new Map<string, number>();
	longestByKind: Record<string, number> = {};
	/** The most entries of each kind handled between two turns, in any gap. */
	mostByKind: Record<string, number> = {};

	handle(kind: string): void {
		this.#handled++;
		this.#kinds.set(kind, (this.#kinds.get(kind) ?? 0) + 1);
	}

	/**
	 * Run `work`, with a `setImmediate` chain beside it that marks each turn of the event loop, and go on marking once
	 * it settled until three turns in a row handle no entry: what it left to later turns counts too.
	 */
	async measure(work: () => unknown): Promise<number> {
		this.#most = 0;
		this.#atLastTurn = this.#handled;
		this.#kinds.clear();
		this.longestByKind = {};
		this.mostByKind = {};
		this.#running = true;
		const turn = (): void => {
			this.#mark();
			if (this.#running) setImmediate(turn);
		};
		setImmediate(turn);
		try {
			await work();
			for (let idle = 0; idle < 3;) {
				const before = this.#handled;
				await new Promise<void>(resolve => setImmediate(resolve));
				idle = this.#handled === before ? idle + 1 : 0;
			}
		} finally {
			this.#running = false;
			this.#mark();
		}
		return this.#most;
	}

	#mark(): void {
		const gap = this.#handled - this.#atLastTurn;
		for (const [kind, count] of this.#kinds) this.mostByKind[kind] = Math.max(this.mostByKind[kind] ?? 0, count);
		if (gap > this.#most) {
			this.#most = gap;
			this.longestByKind = Object.fromEntries(this.#kinds);
		}
		this.#kinds.clear();
		this.#atLastTurn = this.#handled;
	}
}

const meter = new TurnMeter();
/** The entries of the session under test: only their handling counts. */
let watched = new WeakSet<WeakKey>();

// Each note of an entry in the indexes a re-index or a change that names no entry builds again, and each entry the
// indexes in place walk when they hear of a change that names none, as the cold-mark index does.
registerSessionEntryIndex({
	id: "test-turn-meter",
	create: entries => {
		let noted = 0;
		return {
			note(entry: SessionEntry, position: number) {
				noted = position + 1;
				if (watched.has(entry)) meter.handle("index note");
			},
			unknownChange() {
				for (let position = 0; position < noted; position++) {
					if (watched.has(entries[position]!)) meter.handle("index walk");
				}
			},
		};
	},
});

// Each stored base an accepted publish notes for an entry.
const weakMapSet = WeakMap.prototype.set;
WeakMap.prototype.set = function <K extends WeakKey, V>(this: WeakMap<K, V>, key: K, value: V) {
	if (typeof value === "bigint" && watched.has(key)) meter.handle("stored base");
	return weakMapSet.call(this, key, value) as WeakMap<K, V>;
};

/** Count each line the store takes of a whole body, as it takes it. */
function countedLines(lines: Iterable<SessionLine>): Iterable<SessionLine> {
	return {
		*[Symbol.iterator]() {
			for (const line of lines) {
				meter.handle("line");
				yield line;
			}
		},
	};
}

class CountingStorage extends IndexedSessionStorage {
	override writeLinesSync(path: string, lines: Iterable<SessionLine>, options?: SessionStorageWriteOptions): void {
		super.writeLinesSync(path, countedLines(lines), options);
	}
	override writeLinesAtomic(
		path: string,
		lines: Iterable<SessionLine>,
		options?: WriteTextAtomicOptions,
	): Promise<void> {
		return super.writeLinesAtomic(path, countedLines(lines), options);
	}
}

/** What {@link SessionManager.appendMessage} takes. */
type Message = Parameters<SessionManager["appendMessage"]>[0];

function userTurn(index: number): Message {
	return { role: "user", content: `turn ${index}`, timestamp: 1_700_000_000_000 + index } as Message;
}

/** A reply, which gives the session its file. */
function reply(index: number): Message {
	return {
		role: "assistant",
		content: [{ type: "text", text: `reply ${index}` }],
		api: "openai-completions",
		provider: "test",
		model: "test-model",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1_700_000_000_000 + index,
	} as Message;
}

const managers: SessionManager[] = [];
afterEach(async () => {
	for (const manager of managers.splice(0)) await manager.close().catch(() => undefined);
	watched = new WeakSet<WeakKey>();
});

async function longSession(): Promise<{ manager: SessionManager; storage: CountingStorage }> {
	const storage = new CountingStorage(new StreamingMemoryBackend());
	await storage.initialize();
	const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
	managers.push(manager);
	for (let index = 0; index < ENTRIES; index++)
		manager.appendMessage(index % 2 === 0 ? userTurn(index) : reply(index));
	await manager.flush();
	await storage.drain();
	for (const entry of manager.getEntries()) watched.add(entry);
	return { manager, storage };
}

describe("a whole rewrite of a long session on a store that publishes later", () => {
	it("lets the event loop turn while a branch writes the whole body", async () => {
		const { manager, storage } = await longSession();
		const leaf = manager.getLeafId();
		if (!leaf) throw new Error("the session has no leaf");
		const most = await meter.measure(async () => {
			manager.createBranchedSession(leaf);
			await manager.flush();
			await storage.drain();
		});
		expect({
			most,
			atMost: MAX_ENTRIES_WITHOUT_A_TURN,
			byKind: meter.longestByKind,
			eachKind: meter.mostByKind,
		}).toEqual({
			most: Math.min(most, MAX_ENTRIES_WITHOUT_A_TURN),
			atMost: MAX_ENTRIES_WITHOUT_A_TURN,
			byKind: meter.longestByKind,
			eachKind: meter.mostByKind,
		});
	}, 120_000);

	it("lets the event loop turn while an in-place edit rewrites the whole body", async () => {
		const { manager, storage } = await longSession();
		const most = await meter.measure(async () => {
			await manager.rewriteEntries();
			await storage.drain();
		});
		expect({
			most,
			atMost: MAX_ENTRIES_WITHOUT_A_TURN,
			byKind: meter.longestByKind,
			eachKind: meter.mostByKind,
		}).toEqual({
			most: Math.min(most, MAX_ENTRIES_WITHOUT_A_TURN),
			atMost: MAX_ENTRIES_WITHOUT_A_TURN,
			byKind: meter.longestByKind,
			eachKind: meter.mostByKind,
		});
	}, 120_000);
});
