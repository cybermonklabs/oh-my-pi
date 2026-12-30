/**
 * Loads of a transcript of 8 MiB or more, a session manager's and
 * `loadSessionFile`'s, stream it through the storage's `readChunks`. A full
 * rewrite or delete of it between two chunks fails that stream with
 * `SessionReadConflictError` (or ENOENT after the bytes already read); an open
 * (with its header probe), a switch and a `loadSessionFile` then stream the
 * transcript again from its start, a bounded number of times, and never read
 * it as one string. Each test streams a 9 MiB transcript in memory up to five
 * times, so each has a 30 s timeout.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ColdEntryStore } from "@oh-my-pi/pi-coding-agent/session/cold-entry-store";
import { assertStoredSessionRange } from "@oh-my-pi/pi-coding-agent/session/session-entry-ranges";
import type { SessionStorageChunk } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { loadSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { type ColdStoreStats, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	MemorySessionStorage,
	RACED_READ_RETRIES,
	SessionReadConflictError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import * as ttyid from "@oh-my-pi/pi-tui/ttyid";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "../helpers/settings-test-state";

const MiB = 1024 * 1024;
const FILE = "/sessions/p/raced.jsonl";
const TIMESTAMP = "2026-11-18T00:00:00.000Z";
// Past the 8 MiB above which the loader streams.
const BODY =
	`${JSON.stringify({ type: "session", version: 3, id: "raced", timestamp: TIMESTAMP, cwd: "/tmp" })}\n` +
	`${JSON.stringify({ type: "custom", id: "c1", parentId: null, timestamp: TIMESTAMP, customType: "pad", data: "x".repeat(9 * MiB) })}\n`;

/** What the running test acquired; afterEach releases it newest first, each release even after another throws. */
let cleanup: AsyncDisposableStack;
beforeEach(() => {
	cleanup = new AsyncDisposableStack();
});
afterEach(() => cleanup.disposeAsync());

/** Report no terminal until afterEach, so a manager made here overwrites no terminal's `--continue` breadcrumb. */
function withoutTerminal(): void {
	const terminalId = spyOn(ttyid, "getTerminalId").mockReturnValue(null);
	cleanup.defer(() => terminalId.mockRestore());
}

/** A missing file, coded ENOENT as the storages code it. */
function fileMissing(file: string): Error {
	return Object.assign(new Error(`File not found: ${file}`), { code: "ENOENT" });
}

/**
 * In-memory storage that streams a transcript 1 MiB at a time, and fails each
 * stream that `raced` names (by its 1-based pass number) after its first
 * chunk, as a full rewrite made between two chunks fails a chunked read. A
 * stream of a missing transcript fails with ENOENT before it reads anything.
 *
 * A stream from a byte past the start is a resume's suffix probe, a window
 * read back from the end to find the newest compaction
 * (`SessionManager.#readTranscriptTail`, a `readChunksWithHead` that gives the
 * head of the version it reads first): it counts in `probes`, apart from the
 * load's `passes`, and `probeRaced` names the probes raced as above. A resume
 * reads those windows only from a storage that also reads an exact stored
 * range (`readBytesRange`, `canReadSessionTail`): this one reads the same
 * stored bytes its streams read, unraced and uncounted.
 */
class RacedStorage extends MemorySessionStorage {
	passes = 0;
	probes = 0;
	/** Called with each stream's 1-based pass number before the stream reads anything. */
	onPass?: (pass: number) => void;
	/** The probes raced past their first chunk; none unless given. */
	probeRaced?: (probe: number) => boolean;
	/** Error a raced stream throws after its first chunk; defaults to `SessionReadConflictError`. */
	conflict?: (file: string) => Error | Promise<Error>;

	constructor(readonly raced: (pass: number) => boolean) {
		super();
	}

	/** The transcript's stored UTF-8 bytes as they are now; a missing transcript fails with ENOENT. */
	#storedBytes(path: string): Buffer {
		if (!this.existsSync(path)) throw fileMissing(path);
		return Buffer.from(super.readTextSync(path), "utf8");
	}

	/** A probe (a stream from past the start) counts and races as a probe; any other stream as a load pass. */
	#raced(fromByte: number): boolean {
		if (fromByte > 0) {
			// Counted first: an optional call skips its arguments when there is no rule.
			const probe = ++this.probes;
			return this.probeRaced?.(probe) ?? false;
		}
		const pass = ++this.passes;
		this.onPass?.(pass);
		return this.raced(pass);
	}

	/** `bytes` 1 MiB at a time, failing after the first chunk when `raced`. */
	async *#windows(path: string, bytes: Buffer, raced: boolean): AsyncGenerator<Uint8Array> {
		for (let start = 0; start < bytes.byteLength; start += MiB) {
			if (start > 0 && raced) throw this.conflict ? await this.conflict(path) : new SessionReadConflictError(path);
			yield bytes.subarray(start, start + MiB);
		}
	}

	/** Both views read the stored text, which holds its own title; the stored view takes a limit. */
	async *readChunks(path: string, fromByte = 0, view?: "stored", maxBytes?: number): AsyncGenerator<Uint8Array> {
		const raced = this.#raced(fromByte);
		const end = view === "stored" && maxBytes !== undefined ? fromByte + maxBytes : undefined;
		yield* this.#windows(path, this.#storedBytes(path).subarray(fromByte, end), raced);
	}

	/** A resume's read of a cut: one version's first `headBytes` bytes, then its bytes from `fromByte`, as a probe. */
	async *readChunksWithHead(path: string, fromByte: number, headBytes: number): AsyncGenerator<SessionStorageChunk> {
		const raced = this.#raced(fromByte);
		const stored = this.#storedBytes(path);
		yield { title: undefined, head: stored.subarray(0, headBytes) };
		yield* this.#windows(path, stored.subarray(fromByte), raced);
	}

	/** Only `[start, start + bytes)` of the stored bytes, fewer past their end, as file storage reads a range. */
	async readBytesRange(path: string, start: number, bytes: number): Promise<Uint8Array> {
		assertStoredSessionRange(start, bytes);
		return new Uint8Array(this.#storedBytes(path).subarray(start, start + bytes));
	}
}

/** Storage holding `body` at {@link FILE} whose streams `raced` names are raced, and spies on its whole-text reads. */
function racedStorage(raced: (pass: number) => boolean, body = BODY) {
	const storage = new RacedStorage(raced);
	storage.writeTextSync(FILE, body);
	const wholeReads = [spyOn(storage, "readText"), spyOn(storage, "readTextSync")];
	return { storage, wholeReads: () => wholeReads.reduce((total, spy) => total + spy.mock.calls.length, 0) };
}

/**
 * A transcript past 8 MiB, as {@link BODY} is, with a compaction in its first
 * 1 MiB that keeps from `u2`: a load that streams to it moves the older `u1`
 * to a cold store before the stream reaches its second chunk.
 */
const COMPACTED_BODY = [
	{ type: "session", version: 3, id: "compacted", timestamp: TIMESTAMP, cwd: "/tmp" },
	{
		type: "message",
		id: "u1",
		parentId: null,
		timestamp: TIMESTAMP,
		message: { role: "user", content: "older ".repeat(200), timestamp: 1 },
	},
	{
		type: "message",
		id: "u2",
		parentId: "u1",
		timestamp: TIMESTAMP,
		message: { role: "user", content: "kept", timestamp: 2 },
	},
	{
		type: "compaction",
		id: "c1",
		parentId: "u2",
		timestamp: TIMESTAMP,
		summary: "summary",
		firstKeptEntryId: "u2",
		tokensBefore: 1000,
	},
	{ type: "custom", id: "pad", parentId: "c1", timestamp: TIMESTAMP, customType: "pad", data: "x".repeat(9 * MiB) },
]
	.map(entry => `${JSON.stringify(entry)}\n`)
	.join("");

/** The first {@link RACED_READ_RETRIES} streams, which a reader that reads again gets past. */
const firstRetries = (pass: number): boolean => pass <= RACED_READ_RETRIES;
const everyPass = (): boolean => true;

/** A streamed transcript whose header and one entry fit in its first chunk. */
const shortTranscript = (id: string): string =>
	[
		{ type: "session", version: 3, id, timestamp: TIMESTAMP },
		{ type: "custom", id: `${id}-entry`, parentId: null, customType: "note", timestamp: TIMESTAMP },
	]
		.map(record => `${JSON.stringify(record)}\n`)
		.join("") + "\n".repeat(8 * MiB);

/** Make each raced stream of `storage` fail with ENOENT after `replacement` took the transcript's place. */
function replaceMidReadWithEnoent(storage: RacedStorage, replacement: string): void {
	storage.conflict = file => {
		storage.writeTextSync(file, replacement);
		return fileMissing(file);
	};
}

/** Make each raced stream of `storage` fail with ENOENT after the transcript was deleted, with nothing in its place. */
function deleteMidReadWithEnoent(storage: RacedStorage): void {
	storage.conflict = async file => {
		await storage.unlink(file);
		return fileMissing(file);
	};
}

/**
 * The suffix probe's windows a resume of a 9 MiB transcript with no compaction reads before its load
 * ({@link RacedStorage}): 512 KiB, then 2 MiB; the next, 8 MiB, would start before half the session.
 */
const BODY_PROBES = 2;

/**
 * The streams a load on this storage makes after its read, before the session is adopted: a store that names no
 * revision (this one) re-reads what it read before it adopts it, to tell whether it still holds that read
 * (`SessionManager.#snapshotHeld`), and the check of a whole read is one more stream from the start.
 */
const ADOPTION_CHECK_PASSES = 1;

describe("a session manager's load that a full rewrite races", () => {
	/** Each entry `manager` holds, as its type and the length of its data. */
	function held(manager: SessionManager): unknown[] {
		return manager.getEntries().map(entry => [entry.type, entry.type === "custom" ? String(entry.data).length : 0]);
	}

	it("opens the session with every entry, its header probe reading one slice and its load streamed again", async () => {
		// The header probe reads a prefix slice, not a stream, so no race reaches it; the first stream is the
		// load's first pass, raced past its first chunk.
		const { storage, wholeReads } = racedStorage(pass => pass === 1);

		const manager = cleanup.adopt(
			await SessionManager.open(FILE, path.dirname(FILE), storage, { suppressBreadcrumb: true }),
			opened => opened.close(),
		);

		expect({
			held: held(manager),
			sessionId: manager.getSessionId(),
			passes: storage.passes,
			probes: storage.probes,
			wholeReads: wholeReads(),
		}).toEqual({
			held: [["custom", 9 * MiB]],
			sessionId: "raced",
			// The raced pass and its one retry, then the check before the adoption.
			passes: 2 + ADOPTION_CHECK_PASSES,
			probes: BODY_PROBES,
			wholeReads: 0,
		});
	}, 30_000);

	it("opens the session after a race on a header probe that reads past its first chunk", async () => {
		// A header record longer than a chunk: the probe reads a second chunk, which the race cuts off.
		const header = {
			type: "session",
			version: 3,
			id: "raced",
			timestamp: TIMESTAMP,
			cwd: "/tmp",
			pad: "h".repeat(MiB),
		};
		const body = `${JSON.stringify(header)}\n${BODY.slice(BODY.indexOf("\n") + 1)}`;
		const { storage, wholeReads } = racedStorage(pass => pass === 1, body);

		const manager = cleanup.adopt(
			await SessionManager.open(FILE, path.dirname(FILE), storage, { suppressBreadcrumb: true }),
			opened => opened.close(),
		);

		expect({ held: held(manager), sessionId: manager.getSessionId(), wholeReads: wholeReads() }).toEqual({
			held: [["custom", 9 * MiB]],
			sessionId: "raced",
			wholeReads: 0,
		});
	}, 30_000);

	it("switches to the session with every entry, streaming the load again from its start", async () => {
		withoutTerminal();
		const { storage, wholeReads } = racedStorage(firstRetries);
		const manager = cleanup.adopt(SessionManager.create("/tmp", path.dirname(FILE), storage), created =>
			created.close(),
		);

		await manager.setSessionFile(FILE);

		expect({
			held: held(manager),
			sessionId: manager.getSessionId(),
			passes: storage.passes,
			probes: storage.probes,
			wholeReads: wholeReads(),
		}).toEqual({
			held: [["custom", 9 * MiB]],
			sessionId: "raced",
			passes: RACED_READ_RETRIES + 1 + ADOPTION_CHECK_PASSES,
			probes: BODY_PROBES,
			wholeReads: 0,
		});
	}, 30_000);

	it("surfaces the read conflict from a switch raced on every pass, after its retries, with no whole-text read", async () => {
		withoutTerminal();
		const { storage, wholeReads } = racedStorage(everyPass);
		const manager = cleanup.adopt(SessionManager.create("/tmp", path.dirname(FILE), storage), created =>
			created.close(),
		);

		const error = await manager.setSessionFile(FILE).then(
			() => undefined,
			(err: unknown) => err,
		);

		expect(error).toBeInstanceOf(SessionReadConflictError);
		expect({ passes: storage.passes, probes: storage.probes, wholeReads: wholeReads() }).toEqual({
			passes: RACED_READ_RETRIES + 1,
			probes: BODY_PROBES,
			wholeReads: 0,
		});
	}, 30_000);

	it("closes the cold store a raced load opened, keeping only the store of the load that finished", async () => {
		const unraced = racedStorage(() => false, COMPACTED_BODY);
		const whole = cleanup.adopt(
			await SessionManager.open(FILE, path.dirname(FILE), unraced.storage, { suppressBreadcrumb: true }),
			opened => opened.close(),
		);
		const closes = spyOn(ColdEntryStore.prototype, "close");
		// The header probe reads a prefix slice; the first stream is the load's first.
		const { storage } = racedStorage(pass => pass === 1, COMPACTED_BODY);

		const manager = cleanup.adopt(
			await SessionManager.open(FILE, path.dirname(FILE), storage, { suppressBreadcrumb: true }),
			opened => opened.close(),
		);

		const stats = ({ coldEntries, storeBytes }: ColdStoreStats) => ({ coldEntries, storeBytes });
		const closed = closes.mock.calls.length;
		closes.mockRestore();
		expect(stats(whole.coldStoreStats()).coldEntries).toBeGreaterThan(0);
		expect({
			closed,
			stats: stats(manager.coldStoreStats()),
			unracedPasses: unraced.storage.passes,
			passes: storage.passes,
			probes: storage.probes,
		}).toEqual({
			closed: 1,
			stats: stats(whole.coldStoreStats()),
			// The unraced open's own passes, its read and the check before its adoption: a read added to every load
			// fails here, which the count of the raced open beside it cannot tell.
			unracedPasses: 1 + ADOPTION_CHECK_PASSES,
			// The race costs one retry: the unraced open's passes (its read and its check) and one more.
			passes: unraced.storage.passes + 1,
			probes: BODY_PROBES,
		});
	}, 30_000);

	it("loads the content a full write left between the resume's suffix probe and its load", async () => {
		// The probe found no compaction; the load reads from the start, so it reads the body the write left.
		const { storage } = racedStorage(() => false);
		storage.onPass = pass => {
			if (pass === 1) storage.writeTextSync(FILE, shortTranscript("rewritten"));
		};

		const manager = cleanup.adopt(
			await SessionManager.open(FILE, path.dirname(FILE), storage, { suppressBreadcrumb: true }),
			opened => opened.close(),
		);

		expect({
			sessionId: manager.getSessionId(),
			ids: manager.getEntries().map(entry => entry.id),
			passes: storage.passes,
			probes: storage.probes,
		}).toEqual({
			sessionId: "rewritten",
			ids: ["rewritten-entry"],
			passes: 1 + ADOPTION_CHECK_PASSES,
			probes: BODY_PROBES,
		});
	}, 30_000);

	it("reads again from the first window when a full write races the resume's suffix probe, and loads the new body", async () => {
		// The 2 MiB window spans two chunks: the write lands between them, the probe fails as a raced read and starts
		// again from its first window, now over the new body, and the load reads that body.
		const { storage, wholeReads } = racedStorage(() => false);
		storage.probeRaced = probe => probe === 2;
		storage.conflict = file => {
			storage.writeTextSync(file, shortTranscript("rewritten"));
			return new SessionReadConflictError(file);
		};

		const manager = cleanup.adopt(
			await SessionManager.open(FILE, path.dirname(FILE), storage, { suppressBreadcrumb: true }),
			opened => opened.close(),
		);

		expect({
			sessionId: manager.getSessionId(),
			ids: manager.getEntries().map(entry => entry.id),
			passes: storage.passes,
			probes: storage.probes,
			wholeReads: wholeReads(),
		}).toEqual({
			sessionId: "rewritten",
			ids: ["rewritten-entry"],
			passes: 1 + ADOPTION_CHECK_PASSES,
			// The raced pair of windows, then the pair over the new body (8 MiB, which also takes 512 KiB and 2 MiB).
			probes: 2 * BODY_PROBES,
			wholeReads: 0,
		});
	}, 30_000);

	it("gives the entries the ids and parents of the body it loads when a full write lands between the check for entry ids and the load", async () => {
		// If this regresses, opening a current-version session whose entries had
		// no ids while another writer rewrote it with ids renumbers every entry of
		// the new body, so the tree, the leaf and every reference by id break.
		const pad = (fill: string, identity: object) => ({
			type: "custom",
			customType: "pad",
			...identity,
			timestamp: TIMESTAMP,
			data: fill.repeat(9 * MiB),
		});
		const transcript = (entries: object[]) =>
			[{ type: "session", version: 3, id: "raced", timestamp: TIMESTAMP, cwd: "/tmp" }, ...entries]
				.map(entry => `${JSON.stringify(entry)}\n`)
				.join("");
		const unindexed = transcript([pad("u", {}), { type: "custom", customType: "note", timestamp: TIMESTAMP }]);
		const indexed = transcript([
			pad("i", { id: "p0", parentId: null }),
			{ type: "custom", customType: "note", id: "n1", parentId: "p0", timestamp: TIMESTAMP },
		]);
		const { storage } = racedStorage(() => false, unindexed);
		// The streams (the header probe reads a prefix slice): the load's first pass (which stops at the
		// first entry, without an id), the check that reads every entry, then the load.
		storage.onPass = pass => {
			if (pass === 3) storage.writeTextSync(FILE, indexed);
		};

		const manager = cleanup.adopt(
			await SessionManager.open(FILE, path.dirname(FILE), storage, { suppressBreadcrumb: true }),
			opened => opened.close(),
		);

		const entries = manager.getEntries();
		expect({
			entries: entries.map(entry => [entry.id, entry.parentId]),
			// The fill of the pad, which tells the two bodies apart.
			pads: entries.flatMap(entry =>
				entry.type === "custom" && entry.customType === "pad" ? [String(entry.data).charAt(0)] : [],
			),
		}).toEqual({
			entries: [
				["p0", null],
				["n1", "p0"],
			],
			pads: ["i"],
		});
	}, 30_000);

	it("uses the launch workspace when the replacement loaded after the probe has a missing cwd", async () => {
		const root = cleanup.adopt(TempDir.createSync("@omp-raced-open-"), created => created.remove());
		const launch = root.path();
		// Both opens resolve the default session dir; keep it, and any migration of it, inside the temp root.
		useAgentDir(cleanup, path.join(launch, "agent"));
		const originalCwd = path.join(launch, "original");
		const missingCwd = path.join(launch, "missing");
		await fs.mkdir(originalCwd);
		const bodyAt = (id: string, cwd: string) =>
			`${JSON.stringify({ type: "session", version: 3, id, timestamp: TIMESTAMP, cwd })}\n${"\n".repeat(8 * MiB)}`;
		const replacement = bodyAt("replacement", missingCwd);
		const { storage } = racedStorage(() => false, bodyAt("original", originalCwd));
		// The header probe reads a prefix slice of the original; the first stream is the load's.
		storage.onPass = pass => {
			if (pass === 1) storage.writeTextSync(FILE, replacement);
		};
		const options = { initialCwd: launch, suppressBreadcrumb: true };
		const direct = cleanup.adopt(
			await SessionManager.open(FILE, undefined, racedStorage(() => false, replacement).storage, options),
			opened => opened.close(),
		);
		const raced = cleanup.adopt(await SessionManager.open(FILE, undefined, storage, options), opened =>
			opened.close(),
		);
		const workspace = (manager: SessionManager) => [
			manager.getSessionId(),
			manager.getCwd(),
			manager.getSessionDir(),
		];

		expect(workspace(direct)).toEqual([
			"replacement",
			launch,
			SessionManager.getDefaultSessionDir(launch, undefined, storage),
		]);
		expect(workspace(raced)).toEqual(workspace(direct));
	}, 30_000);

	it("retries from the start after ENOENT follows a valid streamed prefix", async () => {
		const { storage, wholeReads } = racedStorage(pass => pass === 1, shortTranscript("partial"));
		replaceMidReadWithEnoent(storage, shortTranscript("replacement"));

		const manager = cleanup.adopt(
			await SessionManager.open(FILE, path.dirname(FILE), storage, { suppressBreadcrumb: true }),
			opened => opened.close(),
		);

		expect(manager.getSessionId()).toBe("replacement");
		expect(manager.getEntries().map(entry => entry.id)).toEqual(["replacement-entry"]);
		expect(wholeReads()).toBe(0);
	}, 30_000);
});

describe("a session file load that a delete races", () => {
	it("reads the replacement from its start instead of returning the prefix read before ENOENT", async () => {
		// If this regresses, an export or other read-only load of a long transcript
		// deleted or replaced mid-read gets its first chunk's entries as the whole session.
		const { storage, wholeReads } = racedStorage(pass => pass === 1, shortTranscript("partial"));
		replaceMidReadWithEnoent(storage, shortTranscript("replacement"));

		const loaded = await loadSessionFile(FILE, storage);

		expect({
			ids: loaded.entries.map(entry => entry.id),
			sourceSize: loaded.sourceSize,
			wholeReads: wholeReads(),
		}).toEqual({
			ids: ["replacement", "replacement-entry"],
			sourceSize: Buffer.byteLength(shortTranscript("replacement")),
			wholeReads: 0,
		});
	}, 30_000);

	it("reads a transcript deleted mid-read with nothing in its place as a missing file", async () => {
		// If this regresses, a long transcript deleted while it is loaded reads as an
		// existing empty file (`sourceSize: 0`) instead of a missing one (`sourceSize: null`).
		const { storage, wholeReads } = racedStorage(pass => pass === 1, shortTranscript("deleted"));
		deleteMidReadWithEnoent(storage);

		const loaded = await loadSessionFile(FILE, storage);

		expect({ loaded, exists: storage.existsSync(FILE), wholeReads: wholeReads() }).toEqual({
			// What the whole-text route returns for a path that does not exist.
			loaded: await loadSessionFile(FILE, new MemorySessionStorage()),
			exists: false,
			wholeReads: 0,
		});
	}, 30_000);

	it("rejects with ENOENT for a transcript deleted mid-read when missing files must throw", async () => {
		const { storage, wholeReads } = racedStorage(pass => pass === 1, shortTranscript("deleted"));
		deleteMidReadWithEnoent(storage);

		await expect(loadSessionFile(FILE, storage, { throwIfMissing: true })).rejects.toMatchObject({ code: "ENOENT" });

		expect(wholeReads()).toBe(0);
	}, 30_000);
});
