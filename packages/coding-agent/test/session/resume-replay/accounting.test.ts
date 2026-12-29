import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { encodeReducerState, type AnySessionReducer } from "../../../src/session/session-reducers";
import { serializeTitleSlot } from "../../../src/session/session-title-slot";
import { cardEventKey } from "../plugin-states";
import { SESSION_REDUCER_READS } from "../session-read-methods";
import type {
	ByteRange,
	DatabaseEvent,
	OpenEvent,
	OperationEvent,
	ReplayAccounting,
	ReplayAccountingInput,
	ReplayEvent,
	ReplayLine,
	ReplayManifest,
	ReplayStop,
	StorageEvent,
} from "./contracts";
import { accountReplay, droppedKeyEvidence } from "./accounting";

const digest = (bytes: Uint8Array | string): string => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const codes = (value: string): number[] => Array.from({ length: value.length }, (_, index) => value.charCodeAt(index));
const base = {
	process: 1,
	stop: 1,
	way: "partial" as const,
	phase: "retain" as const,
	operation: 1,
	elapsedMs: 0,
	rssBytes: 1,
	appendEpoch: "own",
};

async function fixture(
	run: (input: ReplayAccountingInput, bytes: Uint8Array, lines: ReplayLine[], root: string) => Promise<void>,
	extra: Record<string, unknown>[] = [],
	shape: { cut?: Record<string, unknown>; compaction?: Record<string, unknown>; title?: string } = {},
): Promise<void> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "replay-accounting-"));
	try {
		const entries = [
			{ type: "session", id: "session", version: 3 },
			{ type: "message", id: "padding", message: { role: "user", content: "padding" } },
			{
				type: "message",
				id: "position",
				message: { role: "assistant", content: [{ type: "text", text: "position" }] },
			},
			{
				type: "custom",
				id: "marker",
				customType: "hindsight_retain",
				data: { version: 1, scope: "scope", lastEntryId: "position" },
			},
			...extra,
			{ type: "message", id: "cut", message: { role: "user", content: "cut" }, ...shape.cut },
			{ type: "compaction", id: "compaction", firstKeptEntryId: "cut", ...shape.compaction },
		];
		const encoded = entries.map(entry => new TextEncoder().encode(`${JSON.stringify(entry)}\n`));
		const slot =
			shape.title === undefined
				? []
				: [
						new TextEncoder().encode(
							serializeTitleSlot({ title: shape.title, updatedAt: "2026-12-20T00:00:00.000Z" }),
						),
					];
		let at = slot[0]?.length ?? 0;
		const lines = encoded.map((bytes, index) => {
			const line = {
				id: entries[index]!.id as string,
				index: index - 1,
				start: at,
				bytes: bytes.length,
				digest: digest(bytes),
			};
			at += bytes.length;
			return line;
		});
		const bytes = new Uint8Array(await new Blob([...slot, ...encoded]).arrayBuffer());
		const transcript = path.join(root, "session.jsonl");
		await Bun.write(transcript, bytes);
		const cut = lines.at(-2)!;
		const stop: ReplayStop = {
			k: 1,
			compactionId: "compaction",
			entryIndex: lines.length - 2,
			end: bytes.length,
			cut,
			compaction: lines.at(-1)!,
			at: 0,
			resumeAt: 60_000,
			cooldownMovedFrom: null,
			eligible: true,
			exclusion: null,
			walk: [],
			position: {
				position: { kind: "entry", id: "position", line: lines[2]! },
				rawPosition: { kind: "entry", id: "position" },
				markerId: "marker",
				pendingId: null,
				unfinishedId: null,
			},
			cards: 0,
			comparison: false,
			selectionReasons: [],
			model: {} as Model,
			modelSource: { entryId: "assistant", index: 1, selector: "test/model", descriptorSha256: digest("{}") },
			role: { role: "test", issue: null, tree: null, project: "legion", controller: false },
			recordBytes: 1,
			idSetBytes: 1,
			cardTimesBytes: 0,
		};
		const manifest: ReplayManifest = {
			version: 1,
			purpose: "smoke",
			runDir: root,
			source: { path: transcript, bytes: bytes.length, entries: entries.length - 1, sha256: digest(bytes) },
			work: { path: transcript, bytes: bytes.length, sha256: digest(bytes) },
			linesFile: path.join(root, "lines.json"),
			sessionId: "session",
			scope: "scope",
			reducersDigest: "",
			carryRulesDigest: "",
			settingsFile: "",
			roleSettingsFile: "",
			pluginEntries: [],
			recallAnswerFile: path.join(root, "recall.txt"),
			recallAnswerDigest: digest("novel"),
			modelsConfigFile: path.join(root, "models.yml"),
			modelsConfigDigest: digest("providers: {}\n"),
			stops: [stop],
			comparisonStops: [],
			userEntryIndexes: [],
			exactRefusals: {},
			markerBytes: 0,
			largestMarkerBytes: 0,
			markerDecision: "not-needed",
		};
		const queryFile = path.join(root, "query.json");
		await Bun.write(queryFile, JSON.stringify({ scope: "scope", append: { everyNTurns: 1 } }));
		const snapshotFile = path.join(root, "state.json");
		await Bun.write(manifest.recallAnswerFile, "novel");
		await Bun.write(snapshotFile, JSON.stringify({ state: {}, purpose: "hindsight", appendEpoch: "own" }));
		const events: ReplayEvent[] = [
			{
				...base,
				order: 1,
				kind: "operation",
				point: "begin",
				name: "readReducerWindow",
				reducer: "core.memory-transcript",
				queryFile,
				snapshotFile,
			},
			{ ...base, order: 2, kind: "claim", point: "before-read", claimId: 1, confirmed: true, lost: false },
		];
		await run({ manifest, stop, events, backend: "file", sessionPath: "session" }, bytes, lines, root);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
}

/** Storage read `id` of `range` in `operation`, yielding `returned` (by default the range it asked for). */
function read(
	events: ReplayEvent[],
	bytes: Uint8Array,
	range: ByteRange,
	id = 1,
	operation = 1,
	returned = range,
): void {
	const order = (events.at(-1)?.order ?? 0) + 1;
	const start: StorageEvent = {
		...base,
		operation,
		order,
		kind: "storage",
		point: "begin",
		readId: id,
		method: "readChunks",
		path: "session",
		requested: range,
		claimId: 1,
	};
	events.push(
		start,
		{
			...start,
			order: order + 1,
			point: "yield",
			returned,
			digest: digest(bytes.subarray(returned.start, returned.start + returned.bytes)),
		},
		{ ...start, order: order + 2, point: "end" },
	);
}

function finish(events: ReplayEvent[]): void {
	events.push({
		...base,
		order: events.at(-1)!.order + 1,
		kind: "claim",
		point: "after-read",
		claimId: 1,
		confirmed: true,
		lost: false,
	});
}

async function database(
	input: ReplayAccountingInput,
	bytes: Uint8Array,
	lines: ReplayLine[],
	prefix = false,
	readId = 1,
): Promise<void> {
	input.backend = "postgres";
	const layout = {
		version: 1,
		parts: lines.map(line => ({
			path: "session",
			start: line.start,
			bytes: line.bytes,
			digest: line.digest,
			source: line.start === 0 ? "session-content" : "part",
		})),
	};
	input.partLayoutFile = path.join(input.manifest.runDir, "parts.json");
	await Bun.write(input.partLayoutFile, JSON.stringify(layout));
	const events = input.events as ReplayEvent[];
	const readBegin = events.find(
		event => event.kind === "storage" && event.point === "begin" && event.readId === readId,
	) as StorageEvent;
	readBegin.joinTag = `read:${readId}`;
	const selected = readBegin.requested!;
	const rows = lines.filter(line =>
		prefix
			? line.start < input.stop.cut.start
			: line.start < selected.start + selected.bytes && line.start + line.bytes > selected.start,
	);
	const statement: DatabaseEvent = {
		...base,
		operation: readBegin.operation,
		order: readBegin.order + 0.1,
		kind: "database",
		point: "statement",
		connection: 1,
		execution: readId,
		reservation: 1,
		ordinal: readId,
		joinTag: readBegin.joinTag,
		backendPid: 10,
		readId,
		sqlDigest: digest("sql"),
		queryKind: "readPartsTo",
		path: "session",
		bounds: { next: rows[0]!.start, cut: selected.start + selected.bytes },
	};
	const db: ReplayEvent[] = [
		statement,
		...rows.map((line, row): DatabaseEvent => ({
			...statement,
			order: statement.order + (row + 1) / 100,
			point: "row",
			row,
			source: line.start === 0 ? "session-content" : "part",
			partStart: line.start,
			partStoredBytes: line.bytes,
			payloads: [
				{
					column: "content",
					range: { start: line.start, bytes: line.bytes },
					digest: digest(bytes.subarray(line.start, line.start + line.bytes)),
					wireBytes: line.bytes,
				},
			],
		})),
		{ ...statement, point: "end", order: readBegin.order + 0.9 },
	];
	events.push(...db);
	events.sort((left, right) => left.order - right.order);
}

const KiB = 1024;
const MiB = 1024 * KiB;
const bulk = (id: string, bytes: number): Record<string, unknown> => ({
	type: "custom",
	id,
	customType: "replay-test-bulk",
	data: { text: "x".repeat(bytes) },
});
/** Over 4 MiB, so the head's walk may take a second window: `through` and the filler after it lie beyond the first. */
const walkEntries = [
	bulk("bulk", 3_800_000),
	{ type: "message", id: "through", message: { role: "assistant", content: [{ type: "text", text: "through" }] } },
	bulk("filler", 600_000),
];
/** A walk window of the last `bytes` of the stop, as the stop lists it. */
const walkWindow = (size: number, bytes: number): ByteRange => ({ start: size - bytes, bytes });
/** The same window as the head requests it, from the byte before it. */
const walkRequest = (size: number, bytes: number): ByteRange => ({ start: size - bytes - 1, bytes: bytes + 1 });

async function walkOperation(events: ReplayEvent[], root: string, operation = 2): Promise<void> {
	const snapshotFile = path.join(root, "walk-state.json");
	await Bun.write(snapshotFile, JSON.stringify({ state: null, purpose: "open-walk" }));
	events.push({
		...base,
		order: events.at(-1)!.order + 1,
		operation,
		phase: "open",
		kind: "operation",
		point: "begin",
		name: "readTranscriptTail",
		snapshotFile,
	});
}

function storageBegin(events: readonly ReplayEvent[], readId: number): StorageEvent {
	return events.find(
		(event): event is StorageEvent => event.kind === "storage" && event.point === "begin" && event.readId === readId,
	)!;
}

/** The product's in-place rewrite of the session's title slot to `title`, durable at `order`; returns the slot's bytes. */
async function rewriteTitle(
	events: ReplayEvent[],
	root: string,
	title: string,
	order = events.at(-1)!.order + 1,
): Promise<Uint8Array> {
	const slot = new TextEncoder().encode(
		serializeTitleSlot({ title, source: "user", updatedAt: "2026-12-20T00:01:00.000Z" }),
	);
	const file = path.join(root, `title-slot-${title}.jsonl`);
	await Bun.write(file, slot);
	events.push({
		...base,
		order,
		kind: "write",
		point: "title-slot",
		titleSlot: { path: "session", start: 0, bytes: slot.length, digest: digest(slot), file },
	});
	events.sort((left, right) => left.order - right.order);
	return slot;
}

/** A whole read of the session from byte 0 that a stream mismatch started, its yield digesting `bytes`. */
function headRead(events: ReplayEvent[], bytes: Uint8Array, stop: ReplayStop): void {
	events.push({
		...base,
		order: events.at(-1)!.order + 1,
		kind: "status",
		name: "stream-mismatch",
		ok: false,
		errorId: 7,
	});
	read(events, bytes, { start: 0, bytes: stop.cut.start });
	storageBegin(events, 1).causeErrorId = 7;
}

/**
 * SQL storage for read 1 over two stored parts split at the cut, the head (`returned` 0) or the part from the cut (1)
 * returned whole. A title slot rewrite leaves these stored bytes as first stored.
 */
async function storedParts(input: ReplayAccountingInput, bytes: Uint8Array, returned: 0 | 1 = 0): Promise<void> {
	input.backend = "postgres";
	const cut = input.stop.cut.start;
	const parts = [
		{ start: 0, bytes: cut },
		{ start: cut, bytes: bytes.length - cut },
	].map(part => ({
		path: "session",
		...part,
		digest: digest(bytes.subarray(part.start, part.start + part.bytes)),
		source: "part",
	}));
	input.partLayoutFile = path.join(input.manifest.runDir, "parts.json");
	await Bun.write(input.partLayoutFile, JSON.stringify({ version: 1, parts }));
	const part = parts[returned]!;
	const events = input.events as ReplayEvent[];
	const begin = storageBegin(events, 1);
	begin.joinTag = "read:1";
	const statement: DatabaseEvent = {
		...base,
		operation: begin.operation,
		order: begin.order + 0.1,
		kind: "database",
		point: "statement",
		connection: 1,
		execution: 1,
		reservation: 1,
		ordinal: 1,
		joinTag: "read:1",
		backendPid: 10,
		readId: 1,
		sqlDigest: digest("sql"),
		queryKind: "readParts",
		path: "session",
		bounds: {},
	};
	events.push(
		statement,
		{
			...statement,
			order: begin.order + 0.2,
			point: "row",
			row: 0,
			source: "part",
			partStart: part.start,
			partStoredBytes: part.bytes,
			payloads: [
				{
					column: "content",
					range: { start: part.start, bytes: part.bytes },
					digest: part.digest,
					wireBytes: part.bytes,
				},
			],
		},
		{ ...statement, order: begin.order + 0.9, point: "end" },
	);
	events.sort((left, right) => left.order - right.order);
}

describe("chronological storage accounting", () => {
	it("allows the exact held-position stretch once and rejects byte-zero yielding with unchanged query", async () => {
		await fixture(async (input, bytes, lines) => {
			const events = input.events as ReplayEvent[];
			read(events, bytes, { start: lines[2]!.start, bytes: input.stop.cut.start - lines[2]!.start });
			finish(events);
			expect((await accountReplay(input)).failures).toEqual([]);
			const yielded = events.find(event => event.kind === "storage" && event.point === "yield") as StorageEvent;
			yielded.returned = { start: 0, bytes: input.stop.cut.start };
			yielded.digest = digest(bytes.subarray(0, input.stop.cut.start));
			expect((await accountReplay(input)).failures.map(item => item.code)).toContain(
				"yielded-range-outside-permission",
			);
		});
	});

	it("counts repeated ordinary spans across readers in the same append", async () => {
		await fixture(async (input, bytes, lines) => {
			const events = input.events as ReplayEvent[];
			read(events, bytes, lines[2]!, 1);
			read(events, bytes, lines[2]!, 2);
			finish(events);
			expect((await accountReplay(input)).failures.map(item => item.code)).toContain("yielded-line-repeated");
		});
	});

	it("requires an actual named stored range, not merely a one-line request", async () => {
		await fixture(async (input, bytes, lines, root) => {
			const events = input.events as ReplayEvent[];
			const operation = events[0]!;
			if (operation.kind !== "operation") throw new Error("fixture operation");
			await Bun.write(
				operation.snapshotFile!,
				JSON.stringify({ state: { items: { padding: { line: lines[1] } } }, purpose: "hindsight" }),
			);
			read(events, bytes, lines[1]!);
			for (const event of events) if (event.kind === "storage") event.method = "readBytesRange";
			finish(events);
			expect((await accountReplay(input)).failures).toEqual([]);
			await Bun.write(
				path.join(root, "state.json"),
				JSON.stringify({ state: { items: { wrong: { line: lines[1] } } }, purpose: "hindsight" }),
			);
			expect((await accountReplay(input)).failures.map(item => item.code)).toContain(
				"yielded-range-outside-permission",
			);
		});
	});

	it("rejects hidden SQL prefix fetches while yielded spans and final requests remain identical", async () => {
		await fixture(async (input, bytes, lines) => {
			const events = input.events as ReplayEvent[];
			read(events, bytes, { start: lines[2]!.start, bytes: input.stop.cut.start - lines[2]!.start });
			finish(events);
			await database(input, bytes, lines);
			const baseline = await accountReplay(input);
			expect(baseline.failures).toEqual([]);
			const yieldedBefore = events.filter(event => event.kind === "storage");
			const kept = events.filter(event => event.kind !== "database");
			(events as ReplayEvent[]).splice(0, events.length, ...kept);
			await database(input, bytes, lines, true);
			const control = await accountReplay(input);
			expect(events.filter(event => event.kind === "storage")).toEqual(yieldedBefore);
			expect(control.yieldedBytes).toBe(baseline.yieldedBytes);
			expect(control.failures.map(item => item.code)).toContain("database-part-outside-permission");
			expect(control.databasePayloadBytes).toBe(input.stop.cut.start);
		});
	});

	it("does not borrow permission from a later append epoch", async () => {
		await fixture(async (input, bytes, lines, root) => {
			const events = input.events as ReplayEvent[];
			read(events, bytes, lines[1]!);
			const query = path.join(root, "later-query.json");
			await Bun.write(
				query,
				JSON.stringify({
					scope: "scope",
					documentId: "doc",
					documentText: true,
					documentRequest: { replace: true, parts: [], entities: [] },
				}),
			);
			events.push({
				...base,
				order: 6,
				operation: 2,
				appendEpoch: "later",
				kind: "operation",
				point: "begin",
				name: "replace",
				reducer: "core.memory-transcript",
				queryFile: query,
			});
			finish(events);
			expect((await accountReplay(input)).failures.map(item => item.code)).toContain(
				"yielded-range-outside-permission",
			);
		});
	});

	it("fails opaque SQL rows, missing operation joins and bad digests rather than trusting yields", async () => {
		await fixture(async (input, bytes, lines) => {
			const events = input.events as ReplayEvent[];
			read(events, bytes, lines[2]!);
			finish(events);
			await database(input, bytes, lines);
			const row = events.find(event => event.kind === "database" && event.point === "row") as DatabaseEvent;
			row.readId = undefined;
			row.payloads![0]!.digest = digest("wrong");
			expect((await accountReplay(input)).failures.map(item => item.code)).toContain("database-read-join-missing");
			row.readId = 1;
			row.source = undefined;
			expect((await accountReplay(input)).failures.map(item => item.code)).toContain("database-row-opaque");
		});
	});

	it("links each stream mismatch to the full fallback it actually starts", async () => {
		await fixture(async (input, bytes) => {
			const events = input.events as ReplayEvent[];
			events.push({ ...base, order: 3, kind: "status", name: "stream-mismatch", ok: false, errorId: 7 });
			read(events, bytes, { start: 0, bytes: input.stop.cut.start });
			finish(events);
			expect((await accountReplay(input)).failures.map(item => item.code)).toContain("stream-mismatch-unlinked");
			const start = events.find(event => event.kind === "storage" && event.point === "begin") as StorageEvent;
			start.causeErrorId = 7;
			expect((await accountReplay(input)).failures.map(item => item.code)).not.toContain("stream-mismatch-unlinked");
		});
	});

	it("rejects a repeated SQL page even when its duplicate is discarded before yielding", async () => {
		await fixture(async (input, bytes, lines) => {
			const events = input.events as ReplayEvent[];
			read(events, bytes, { start: lines[2]!.start, bytes: input.stop.cut.start - lines[2]!.start });
			finish(events);
			await database(input, bytes, lines);
			const baseline = await accountReplay(input);
			expect(baseline.failures).toEqual([]);
			const repeated = events
				.filter((event): event is DatabaseEvent => event.kind === "database")
				.map(event => ({
					...event,
					execution: 2,
					ordinal: 2,
					order: event.order + 0.001,
				}));
			events.push(...repeated);
			events.sort((left, right) => left.order - right.order);
			const control = await accountReplay(input);
			expect(control.failures.map(failure => failure.code)).toContain("database-part-repeated-in-call");
			expect(control.yieldedBytes).toBe(baseline.yieldedBytes);
			expect(control.databasePayloadBytes).toBe(baseline.databasePayloadBytes * 2);
			expect(control.reads[0]!.calls?.[1]?.repeatedParts).toBe(2);
		});
	});

	it("does not exempt every open-phase read, nor a walk in a session too short for one", async () => {
		await fixture(async (input, bytes, lines, root) => {
			const events = input.events as ReplayEvent[];
			const operation = events[0]!;
			if (operation.kind !== "operation") throw new Error("fixture operation");
			operation.reducer = undefined;
			operation.phase = "open";
			operation.queryFile = undefined;
			await Bun.write(path.join(root, "state.json"), JSON.stringify({ state: {}, purpose: "open-header" }));
			read(events, bytes, lines[1]!);
			finish(events);
			expect((await accountReplay(input)).failures.map(failure => failure.code)).toContain(
				"yielded-range-outside-permission",
			);
			await Bun.write(path.join(root, "state.json"), JSON.stringify({ state: {}, purpose: "open-walk" }));
			const storage = events.filter((event): event is StorageEvent => event.kind === "storage");
			for (const event of storage)
				event.requested = { start: lines[1]!.start, bytes: input.stop.end - lines[1]!.start };
			const walked = await accountReplay(input);
			expect(walked.failures.map(failure => failure.code)).toContain("open-walk-outside-terminal-window");
			expect(walked.reads[0]!.exempt).toBeUndefined();
			input.stop.walk = [{ start: lines[1]!.start + 1, bytes: input.stop.end - lines[1]!.start - 1 }];
			expect((await accountReplay(input)).failures.map(failure => failure.code)).toContain("walk-chain-mismatch");
		});
	});

	it("follows the chain it derives to the first kept entry, each window once and ending at the stop's end", async () => {
		await fixture(async (input, bytes, lines, root) => {
			const events = input.events as ReplayEvent[];
			const size = input.stop.end;
			input.stop.walk = [walkWindow(size, 512 * KiB)];
			await walkOperation(events, root);
			read(events, bytes, walkRequest(size, 512 * KiB), 1, 2);
			finish(events);
			await database(input, bytes, lines);
			const baseline = await accountReplay(input);
			expect(baseline.failures).toEqual([]);
			expect(baseline.reads.map(item => [item.cause, item.exempt])).toEqual([["open-walk", "walk"]]);
			const filler = lines.find(line => line.id === "filler")!;
			expect(baseline.boundaryBytes).toBe(size - 512 * KiB - 1 - filler.start);
			input.stop.walk = [walkWindow(size, 512 * KiB), walkWindow(size, 2 * MiB)];
			expect((await accountReplay(input)).failures.map(failure => failure.code)).toContain("walk-chain-mismatch");
			input.stop.walk = [walkWindow(size, 512 * KiB)];
			const statement = events.find(
				(event): event is DatabaseEvent => event.kind === "database" && event.point === "statement",
			)!;
			const through = lines.find(line => line.id === "through")!;
			events.push({
				...statement,
				point: "row",
				order: statement.order + 0.001,
				row: -1,
				source: "part",
				partStart: through.start,
				partStoredBytes: through.bytes,
				payloads: [
					{
						column: "content",
						range: { start: through.start, bytes: through.bytes },
						digest: through.digest,
						wireBytes: through.bytes,
					},
				],
			});
			events.sort((left, right) => left.order - right.order);
			expect((await accountReplay(input)).failures.map(failure => failure.code)).toContain(
				"database-part-outside-permission",
			);
			events.splice(
				events.findIndex(
					event => event.kind === "database" && event.point === "row" && event.partStart === through.start,
				),
				1,
			);
			const walk = storageBegin(events, 1);
			walk.requested = { start: walk.requested!.start, bytes: walk.requested!.bytes - 1 };
			expect((await accountReplay(input)).failures.map(failure => failure.code)).toContain(
				"walk-window-end-mismatch",
			);
			walk.requested = walkRequest(size, 512 * KiB);
			read(events, bytes, walkRequest(size, 512 * KiB), 2, 2);
			expect((await accountReplay(input)).failures.map(failure => failure.code)).toContain(
				"open-walk-outside-terminal-window",
			);
		}, walkEntries);
	});

	it("ends the chain at the replay-through entry when the first kept id is empty, and requires its terminal window", async () => {
		await fixture(
			async (input, bytes, _lines, root) => {
				const events = input.events as ReplayEvent[];
				const size = input.stop.end;
				input.stop.walk = [walkWindow(size, 512 * KiB)];
				await walkOperation(events, root);
				read(events, bytes, walkRequest(size, 512 * KiB), 1, 2);
				events.push({
					...base,
					order: events.at(-1)!.order + 1,
					kind: "open",
					path: "partial",
					recordId: "compaction",
					cutId: "cut",
					cause: "record",
				});
				finish(events);
				const failures = async (): Promise<string[]> =>
					(await accountReplay(input)).failures.map(failure => failure.code);
				expect(await failures()).toContain("walk-chain-mismatch");
				input.stop.walk = [walkWindow(size, 512 * KiB), walkWindow(size, 2 * MiB)];
				expect(await failures()).toEqual(["walk-terminal-missing"]);
				read(events, bytes, walkRequest(size, 2 * MiB), 2, 2);
				expect(await failures()).toEqual([]);
				events.splice(0, events.length, ...events.filter(event => event.kind !== "storage"));
				expect(await failures()).toEqual(["walk-terminal-missing"]);
			},
			walkEntries,
			{ compaction: { firstKeptEntryId: "", providerReplayThroughEntryId: "through" } },
		);
	});

	it("stops the chain of a compaction that names no kept entry at the compaction itself", async () => {
		await fixture(
			async (input, bytes, _lines, root) => {
				const events = input.events as ReplayEvent[];
				const size = input.stop.end;
				expect(input.stop.cut.start).toBeLessThan(size - 512 * KiB);
				input.stop.walk = [walkWindow(size, 512 * KiB)];
				await walkOperation(events, root);
				read(events, bytes, walkRequest(size, 512 * KiB), 1, 2);
				finish(events);
				expect((await accountReplay(input)).failures).toEqual([]);
				input.stop.walk = [walkWindow(size, 512 * KiB), walkWindow(size, 2 * MiB)];
				read(events, bytes, walkRequest(size, 2 * MiB), 2, 2);
				const failures = (await accountReplay(input)).failures.map(failure => failure.code);
				expect(failures).toContain("walk-chain-mismatch");
				expect(failures).toContain("open-walk-outside-terminal-window");
			},
			[bulk("bulk", 3_800_000)],
			{ cut: { message: { role: "user", content: "c".repeat(600_000) } }, compaction: { firstKeptEntryId: "" } },
		);
	});

	it("lists every window within half the stop where no window holds the kept entry, and lets the open then read whole", async () => {
		await fixture(
			async (input, bytes, _lines, root) => {
				const events = input.events as ReplayEvent[];
				const size = input.stop.end;
				input.stop.eligible = false;
				input.stop.exclusion = "tail-window";
				input.stop.walk = [walkWindow(size, 512 * KiB)];
				await walkOperation(events, root);
				read(events, bytes, walkRequest(size, 512 * KiB), 1, 2);
				read(events, bytes, walkRequest(size, 2 * MiB), 2, 2);
				events.push({
					...base,
					order: events.at(-1)!.order + 1,
					kind: "open",
					path: "full",
					recordId: null,
					cutId: null,
					cause: "tail-rule",
				});
				finish(events);
				expect((await accountReplay(input)).failures.map(failure => failure.code)).toEqual(["walk-chain-mismatch"]);
				input.stop.walk = [walkWindow(size, 512 * KiB), walkWindow(size, 2 * MiB)];
				expect((await accountReplay(input)).failures).toEqual([]);
			},
			walkEntries,
			{ compaction: { firstKeptEntryId: "padding" } },
		);
	});

	it("fails a compaction whose kept entry the stop does not hold", async () => {
		await fixture(
			async input => {
				finish(input.events as ReplayEvent[]);
				expect((await accountReplay(input)).failures.map(failure => failure.code)).toEqual([
					"walk-stop-entry-missing",
				]);
			},
			[],
			{ compaction: { firstKeptEntryId: "missing" } },
		);
	});

	it("allows only independently named patch and prune target lines, not adjacent payload", async () => {
		const patch = {
			type: "custom",
			id: "patch",
			customType: "entry_patch",
			data: { patches: [{ entryId: "padding", patch: {} }] },
		};
		const prune = {
			type: "custom",
			id: "prune",
			customType: "tool_result_prune",
			data: { results: [{ entryId: "position" }] },
		};
		await fixture(
			async (input, bytes, lines) => {
				const events = input.events as ReplayEvent[];
				read(events, bytes, lines[1]!);
				finish(events);
				const baseline = await accountReplay(input);
				expect(baseline.failures).toEqual([]);
				expect(baseline.reads[0]!.exempt).toBe("set-aside");
				const storage = events.filter((event): event is StorageEvent => event.kind === "storage");
				for (const event of storage) event.requested = { start: 0, bytes: lines[1]!.start + lines[1]!.bytes };
				const yielded = storage.find(event => event.point === "yield")!;
				yielded.returned = storage[0]!.requested!;
				yielded.digest = digest(bytes.subarray(0, yielded.returned.bytes));
				const control = await accountReplay(input);
				expect(control.failures.map(failure => failure.code)).toContain("yielded-range-outside-permission");
				expect(control.reads[0]!.exempt).toBeUndefined();
			},
			[patch, prune],
		);
	});

	it("permits replace claim streams but rejects a whole read without its own typed-throw identity", async () => {
		const claim = {
			type: "custom",
			id: "claim",
			customType: "hindsight_append_pending",
			data: {
				version: 1,
				scopeCodes: codes("scope"),
				documentCodes: codes("doc"),
				operationCodes: codes("op"),
				lastEntryCodes: codes("position"),
				parts: ["claim"],
				entities: [],
			},
		};
		const marker = {
			type: "custom",
			id: "settled",
			customType: "hindsight_append",
			data: {
				version: 1,
				scopeCodes: codes("scope"),
				documentCodes: codes("doc"),
				lastOperationCodes: codes("op"),
				lastEntryCodes: codes("position"),
				refused: false,
				replaceNext: false,
				openOperationCodes: [],
				entities: [],
				entityClaims: 1,
			},
		};
		await fixture(
			async (input, bytes, lines, root) => {
				input.stop.position.markerId = "settled";
				input.stop.position.pendingId = "claim";
				const events = input.events as ReplayEvent[];
				await Bun.write(
					path.join(root, "query.json"),
					JSON.stringify({
						scope: "scope",
						documentId: "doc",
						documentText: true,
						documentRequest: { replace: true, parts: [], entities: [] },
					}),
				);
				const first = lines.find(line => line.id === "claim")!;
				read(events, bytes, { start: first.start, bytes: input.stop.cut.start - first.start });
				finish(events);
				const baseline = await accountReplay(input);
				expect(baseline.failures).toEqual([]);
				expect(baseline.wholeSessionRead).toBe(true);
				const yielded = events.find(
					(event): event is StorageEvent => event.kind === "storage" && event.point === "yield",
				)!;
				yielded.returned = { start: 0, bytes: input.stop.cut.start };
				yielded.digest = digest(bytes.subarray(0, input.stop.cut.start));
				expect((await accountReplay(input)).failures.map(failure => failure.code)).toContain(
					"yielded-range-outside-permission",
				);
				events.push({
					...base,
					order: 2.5,
					kind: "throw",
					errorId: 8,
					reducer: "core.memory-transcript",
					caller: "read",
					reason: digest("not-a-permission"),
				});
				events.sort((left, right) => left.order - right.order);
				const begin = events.find(
					(event): event is StorageEvent => event.kind === "storage" && event.point === "begin",
				)!;
				begin.causeErrorId = 8;
				expect((await accountReplay(input)).failures).toEqual([]);
			},
			[claim, marker],
		);
	});

	it("requires the independently identified unfinished record when its endpoint was not held", async () => {
		const pending = {
			type: "custom",
			id: "unfinished",
			customType: "hindsight_retain_pending",
			data: {
				version: 1,
				scopeCodes: codes("scope"),
				lastEntryCodes: codes("cut"),
				firstEntryCodes: codes("position"),
				transcriptParts: ["old"],
				sourceTime: 0,
				documentTime: 0,
				sessionIdCodes: codes("session"),
			},
		};
		await fixture(
			async (input, bytes, _lines, root) => {
				const events = input.events as ReplayEvent[];
				input.stop.position.pendingId = "unfinished";
				input.stop.position.unfinishedId = "unfinished";
				input.stop.position.position = { kind: "unknown", recordId: "unfinished", namedId: "cut", role: "pending" };
				const operation = events[0]!;
				if (operation.kind !== "operation") throw new Error("fixture operation");
				await Bun.write(
					operation.queryFile!,
					JSON.stringify({ scope: "scope", completing: { pendingEntryId: "unfinished", lastEntryId: "cut" } }),
				);
				read(events, bytes, { start: 0, bytes: input.stop.cut.start });
				finish(events);
				const unknown = await accountReplay(input);
				expect(unknown.failures).toEqual([]);
				expect(unknown.wholeSessionRead).toBe(true);
				const wrong = path.join(root, "wrong-query.json");
				await Bun.write(
					wrong,
					JSON.stringify({ scope: "scope", completing: { pendingEntryId: "other", lastEntryId: "cut" } }),
				);
				operation.queryFile = wrong;
				expect((await accountReplay(input)).failures.map(failure => failure.code)).toContain(
					"unfinished-completion-mismatch",
				);
			},
			[pending],
		);
	});

	it("checks named header caps and rejects a clock-guard load independently of reason text", async () => {
		await fixture(async (input, bytes, lines, root) => {
			const events = input.events as ReplayEvent[];
			const operation = events[0]!;
			if (operation.kind !== "operation") throw new Error("fixture operation");
			operation.reducer = undefined;
			operation.queryFile = undefined;
			await Bun.write(path.join(root, "state.json"), JSON.stringify({ state: {}, purpose: "lease-header" }));
			read(events, bytes, { start: 0, bytes: lines[0]!.bytes });
			finish(events);
			expect((await accountReplay(input)).failures).toEqual([]);
			const begin = events.find(
				(event): event is StorageEvent => event.kind === "storage" && event.point === "begin",
			)!;
			begin.requested = { start: 0, bytes: 65_536 };
			const claimed = await accountReplay(input);
			expect(claimed.failures).toEqual([]);
			expect(claimed.reads.map(item => [item.cause, item.exempt])).toEqual([["lease-header", "lease-claim"]]);
			begin.requested = { start: 0, bytes: 65_537 };
			expect((await accountReplay(input)).failures.map(failure => failure.code)).toContain(
				"yielded-range-outside-permission",
			);
			events.push({
				...base,
				kind: "load",
				point: "begin",
				loadId: 1,
				reason: digest("unrelated"),
				guard: "clock",
				order: 7,
			});
			expect((await accountReplay(input)).failures.map(failure => failure.code)).toContain("guard-prefix-read");
		});
	});

	it("lets the lookup and open header reads take the first 1 MiB as a byte window, in a session shorter than that, and no more", async () => {
		await fixture(async (input, bytes, _lines, root) => {
			const events = input.events as ReplayEvent[];
			const operation = events[0]!;
			if (operation.kind !== "operation") throw new Error("fixture operation");
			operation.reducer = undefined;
			operation.queryFile = undefined;
			read(events, bytes, { start: 0, bytes: bytes.length });
			finish(events);
			const begin = storageBegin(events, 1);
			for (const purpose of ["lookup-header", "open-header"]) {
				await Bun.write(path.join(root, "state.json"), JSON.stringify({ state: {}, purpose }));
				begin.requested = { start: 0, bytes: MiB };
				const accepted = await accountReplay(input);
				expect(accepted.failures).toEqual([]);
				expect(accepted.reads.map(item => [item.cause, item.exempt])).toEqual([[purpose, "header"]]);
				begin.requested = { start: 0, bytes: MiB + 1 };
				const refused = await accountReplay(input);
				expect(refused.failures.map(failure => failure.code)).toContain("yielded-range-outside-permission");
				expect(refused.reads[0]!.exempt).toBeUndefined();
			}
		});
	});

	it("takes the part holding the open header window's last byte whole as a boundary part, not the part after it", async () => {
		await fixture(async (input, bytes, lines, root) => {
			const events = input.events as ReplayEvent[];
			const operation = events[0]!;
			if (operation.kind !== "operation") throw new Error("fixture operation");
			operation.reducer = undefined;
			operation.queryFile = undefined;
			await Bun.write(path.join(root, "state.json"), JSON.stringify({ state: {}, purpose: "open-header" }));
			read(events, bytes, { start: 0, bytes: lines[1]!.start + 1 });
			finish(events);
			await database(input, bytes, lines);
			for (const event of events) if (event.kind === "database") event.queryKind = "readParts";
			const baseline = await accountReplay(input);
			expect(baseline.failures).toEqual([]);
			expect(baseline.boundaryBytes).toBe(lines[1]!.bytes - 1);
			const statement = events.find(
				(event): event is DatabaseEvent => event.kind === "database" && event.point === "statement",
			)!;
			events.push({
				...statement,
				point: "row",
				order: statement.order + 0.5,
				row: 2,
				source: "part",
				partStart: lines[2]!.start,
				partStoredBytes: lines[2]!.bytes,
				payloads: [
					{
						column: "content",
						range: { start: lines[2]!.start, bytes: lines[2]!.bytes },
						digest: lines[2]!.digest,
						wireBytes: lines[2]!.bytes,
					},
				],
			});
			events.sort((left, right) => left.order - right.order);
			expect((await accountReplay(input)).failures.map(failure => failure.code)).toContain(
				"database-part-outside-permission",
			);
		});
	});

	it("counts rows returned before SQL error and fails a payload whose digest does not match stored bytes", async () => {
		await fixture(async (input, bytes, lines) => {
			const events = input.events as ReplayEvent[];
			read(events, bytes, { start: lines[2]!.start, bytes: input.stop.cut.start - lines[2]!.start });
			finish(events);
			await database(input, bytes, lines);
			const baseline = await accountReplay(input);
			const end = events.find(
				(event): event is DatabaseEvent => event.kind === "database" && event.point === "end",
			)!;
			end.point = "error";
			const row = events.find(
				(event): event is DatabaseEvent => event.kind === "database" && event.point === "row",
			)!;
			row.payloads![0]!.digest = digest("wrong");
			const control = await accountReplay(input);
			expect(control.databasePayloadBytes).toBe(baseline.databasePayloadBytes);
			expect(control.databasePartFetches).toBe(baseline.databasePartFetches);
			expect(control.failures.map(failure => failure.code)).toContain("database-payload-digest-mismatch");
		});
	});

	it("accepts the turn's own claim completion only in its append epoch and with its own endpoint", async () => {
		await fixture(async (input, bytes, _lines, root) => {
			const events = input.events as ReplayEvent[];
			const written = [
				{
					type: "message",
					id: "turn",
					parentId: "compaction",
					message: { role: "assistant", content: [{ type: "text", text: "turn" }] },
				},
				{
					type: "custom",
					id: "own-claim",
					customType: "hindsight_append_pending",
					data: {
						version: 1,
						scopeCodes: codes("scope"),
						documentCodes: codes("doc"),
						operationCodes: codes("op"),
						lastEntryCodes: codes("turn"),
						parts: ["turn"],
						entities: [],
					},
				},
			];
			let at = bytes.length;
			for (const [index, entry] of written.entries()) {
				const line = new TextEncoder().encode(`${JSON.stringify(entry)}\n`);
				const file = path.join(root, `${entry.id}.jsonl`);
				await Bun.write(file, line);
				events.push({
					...base,
					order: 3 + index,
					kind: "write",
					point: "entry",
					entryFile: file,
					entryId: entry.id,
					entryType: entry.type,
					turnOwned: true,
					stored: { id: entry.id, index: 100 + index, start: at, bytes: line.length, digest: digest(line) },
				});
				at += line.length;
			}
			const query = path.join(root, "complete.json");
			await Bun.write(
				query,
				JSON.stringify({ scope: "scope", completing: { pendingEntryId: "own-claim", lastEntryId: "turn" } }),
			);
			events.push({
				...base,
				order: 5,
				operation: 2,
				kind: "operation",
				point: "begin",
				name: "SessionManager.readReducer",
				reducer: "core.memory-transcript",
				queryFile: query,
				snapshotFile: path.join(root, "state.json"),
			});
			finish(events);
			expect((await accountReplay(input)).failures).toEqual([]);
			await Bun.write(
				query,
				JSON.stringify({ scope: "scope", completing: { pendingEntryId: "own-claim", lastEntryId: "position" } }),
			);
			expect((await accountReplay(input)).failures.map(failure => failure.code)).toContain(
				"unfinished-completion-mismatch",
			);
			const marker = {
				type: "custom",
				id: "settled",
				customType: "hindsight_retain",
				data: { version: 1, scope: "scope", lastEntryId: "turn" },
			};
			const line = new TextEncoder().encode(`${JSON.stringify(marker)}\n`);
			const file = path.join(root, "settled.jsonl");
			await Bun.write(file, line);
			events.splice(
				events.findIndex(event => event.kind === "operation" && event.operation === 2),
				0,
				{
					...base,
					order: 4.5,
					kind: "write",
					point: "entry",
					entryFile: file,
					entryId: "settled",
					entryType: "custom",
					turnOwned: true,
					stored: { id: "settled", index: 102, start: at, bytes: line.length, digest: digest(line) },
				},
			);
			await Bun.write(
				query,
				JSON.stringify({ scope: "scope", completing: { pendingEntryId: "own-claim", lastEntryId: "turn" } }),
			);
			expect((await accountReplay(input)).failures.map(failure => failure.code)).toContain(
				"unfinished-completion-mismatch",
			);
		});
	});

	it("counts a full open that a fence or a hook makes as the open's whole read, and fails one by R6's rule, the guard or no named cause", async () => {
		await fixture(async input => {
			const opened = [...input.events];
			const open = async (cause: OpenEvent["cause"], eligible = true): Promise<ReplayAccounting> => {
				const events: ReplayEvent[] = [
					...opened,
					{ ...base, order: 3, kind: "open", path: "full", recordId: null, cutId: null, cause },
				];
				finish(events);
				input.events = events;
				input.stop.eligible = eligible;
				return accountReplay(input);
			};
			for (const cause of ["fence", "hook"] as const) {
				const counted = await open(cause);
				expect(counted.failures).toEqual([]);
				expect(counted.reads.map(read => [read.cause, read.whole, read.allowed])).toEqual([
					[`full-open:${cause}`, true, true],
				]);
				expect(counted.wholeSessionRead).toBe(true);
			}
			for (const cause of ["tail-rule", "clock", "digest", "other", "record"] as const)
				expect((await open(cause)).failures.map(failure => failure.code)).toEqual(["forbidden-full-open"]);
			expect((await open("tail-rule", false)).failures).toEqual([]);
		});
	});

	it("counts a stream mismatch's fallback at a held position as the whole read it starts", async () => {
		await fixture(async (input, bytes) => {
			const events = input.events as ReplayEvent[];
			headRead(events, bytes, input.stop);
			finish(events);
			expect(input.stop.position.position.kind).toBe("entry");
			const answered = await accountReplay(input);
			expect(answered.failures).toEqual([]);
			expect(answered.reads.map(read => [read.cause, read.whole, read.allowed, read.exempt])).toEqual([
				["stream-mismatch", true, true, "counted"],
			]);
			expect(answered.wholeSessionRead).toBe(true);
			storageBegin(events, 1).causeErrorId = undefined;
			const unanswered = (await accountReplay(input)).failures.map(failure => failure.code);
			expect(unanswered).toContain("stream-mismatch-unlinked");
			expect(unanswered).toContain("yielded-range-outside-permission");
		});
	});

	it("allows a range read of each one line a reducer other than the memory transcript names, never of two joined", async () => {
		await fixture(async (input, bytes, lines, root) => {
			const opened = [...input.events];
			const query = path.join(root, "recall-query.json");
			const state = path.join(root, "recall-state.json");
			await Bun.write(query, JSON.stringify({ scope: "scope" }));
			await Bun.write(
				state,
				JSON.stringify({
					state: { first: { id: "padding", line: lines[1] }, second: { id: "position", line: lines[2] } },
					purpose: "hindsight",
				}),
			);
			const reading = async (range: ByteRange): Promise<ReplayAccounting> => {
				const events: ReplayEvent[] = [
					...opened,
					{
						...base,
						order: 3,
						operation: 2,
						parentOperation: 1,
						kind: "operation",
						point: "begin",
						name: "SessionManager.readReducer",
						reducer: "core.memory-recall",
						queryFile: query,
						snapshotFile: state,
					},
				];
				read(events, bytes, range, 1, 2);
				for (const event of events) if (event.kind === "storage") event.method = "readBytesRange";
				finish(events);
				input.events = events;
				return accountReplay(input);
			};
			for (const line of [lines[1]!, lines[2]!]) {
				const named = await reading(line);
				expect(named.failures).toEqual([]);
				expect(named.reads.map(read => [read.cause, read.exempt])).toEqual([["named-lines", "named-line"]]);
			}
			const joined = { start: lines[1]!.start, bytes: lines[1]!.bytes + lines[2]!.bytes };
			const part = { start: lines[1]!.start, bytes: lines[1]!.bytes - 1 };
			for (const range of [joined, part])
				expect((await reading(range)).failures.map(failure => failure.code)).toContain(
					"yielded-range-outside-permission",
				);
		});
	});

	it("fails a Hindsight read of stored bytes past the cut unless the reader's state names that line", async () => {
		await fixture(async (input, bytes, lines, root) => {
			const opened = [...input.events];
			const cut = input.stop.cut;
			const stretch = { start: lines[2]!.start, bytes: cut.start - lines[2]!.start };
			const reading = async (range: ByteRange, reader?: string, stored = false): Promise<ReplayAccounting> => {
				const events: ReplayEvent[] = [...opened];
				if (reader)
					events.push({
						...base,
						order: 3,
						operation: 2,
						parentOperation: 1,
						kind: "operation",
						point: "begin",
						name: "SessionManager.readReducer",
						reducer: "core.memory-recall",
						queryFile: path.join(root, "query.json"),
						snapshotFile: reader,
					});
				read(events, bytes, range, 1, reader ? 2 : 1);
				if (reader) for (const event of events) if (event.kind === "storage") event.method = "readBytesRange";
				finish(events);
				input.events = events;
				input.backend = "file";
				input.partLayoutFile = undefined;
				if (stored) await database(input, bytes, lines);
				return accountReplay(input);
			};
			expect((await reading(stretch)).failures).toEqual([]);
			expect((await reading(stretch, undefined, true)).failures).toEqual([]);
			const past = { start: stretch.start, bytes: stretch.bytes + cut.bytes };
			const yielded = await reading(past);
			expect(yielded.failures.map(failure => failure.code)).toEqual(["yielded-range-outside-permission"]);
			expect(yielded.reads.map(read => [read.cause, read.allowed])).toEqual([["unpermitted-after-cut", false]]);
			expect((await reading(past, undefined, true)).failures.map(failure => failure.code)).toContain(
				"database-part-outside-permission",
			);
			const naming = path.join(root, "naming-state.json");
			await Bun.write(naming, JSON.stringify({ state: { kept: { id: "cut", line: cut } }, purpose: "hindsight" }));
			expect((await reading(cut, naming)).failures).toEqual([]);
			const silent = path.join(root, "silent-state.json");
			await Bun.write(silent, JSON.stringify({ state: {}, purpose: "hindsight" }));
			expect((await reading(cut, silent)).failures.map(failure => failure.code)).toEqual([
				"yielded-range-outside-permission",
			]);
		});
	});

	it("holds a named-line call's bytes past the cut to its line, also where a fetched boundary part holds more", async () => {
		await fixture(async (input, bytes, _lines, root) => {
			const opened = [...input.events];
			const { cut, compaction } = input.stop;
			const naming = path.join(root, "naming-state.json");
			await Bun.write(naming, JSON.stringify({ state: { kept: { id: "cut", line: cut } }, purpose: "hindsight" }));
			const reading = async (returned: ByteRange, stored: boolean): Promise<ReplayAccounting> => {
				const events: ReplayEvent[] = [
					...opened,
					{
						...base,
						order: 3,
						operation: 2,
						parentOperation: 1,
						kind: "operation",
						point: "begin",
						name: "SessionManager.readReducer",
						reducer: "core.memory-recall",
						queryFile: path.join(root, "query.json"),
						snapshotFile: naming,
					},
				];
				read(events, bytes, cut, 1, 2, returned);
				for (const event of events) if (event.kind === "storage") event.method = "readBytesRange";
				finish(events);
				input.events = events;
				input.backend = "file";
				input.partLayoutFile = undefined;
				// One stored part runs from the cut to the end: the named line's boundary part, fetched whole.
				if (stored) await storedParts(input, bytes, 1);
				return accountReplay(input);
			};
			for (const stored of [false, true]) {
				const inside = await reading(cut, stored);
				expect(inside.failures).toEqual([]);
				expect(inside.reads.map(read => read.exempt)).toEqual(["named-line"]);
				for (const returned of [compaction, { start: cut.start, bytes: cut.bytes + compaction.bytes }]) {
					const outside = await reading(returned, stored);
					expect(outside.failures.map(failure => failure.code)).toEqual(["yielded-range-outside-permission"]);
					expect(outside.reads.map(read => [read.cause, read.allowed, read.exempt])).toEqual([
						["unpermitted-after-cut", false, "named-line"],
					]);
				}
			}
		});
	});

	it("refuses a Hindsight stream's bytes outside its stretch without counting a whole-session read", async () => {
		await fixture(async (input, bytes, lines, root) => {
			const opened = [...input.events];
			const other = path.join(root, "other-state.json");
			await Bun.write(other, JSON.stringify({ state: null, purpose: "other" }));
			const fromZero = async (operation: 1 | 2, stored = false): Promise<ReplayAccounting> => {
				const events: ReplayEvent[] = [...opened];
				if (operation === 2)
					events.push({
						...base,
						order: 3,
						operation: 2,
						kind: "operation",
						point: "begin",
						name: "SessionManager.loadEntries",
						snapshotFile: other,
					});
				read(events, bytes, { start: 0, bytes: input.stop.cut.start }, 1, operation);
				finish(events);
				input.events = events;
				input.backend = "file";
				input.partLayoutFile = undefined;
				if (stored) await database(input, bytes, lines);
				return accountReplay(input);
			};
			for (const stored of [false, true]) {
				const stream = await fromZero(1, stored);
				const codes = stream.failures.map(failure => failure.code);
				expect(codes).toContain("yielded-range-outside-permission");
				if (stored) expect(codes).toContain("database-part-outside-permission");
				expect(stream.reads.map(read => [read.whole, read.allowed])).toEqual([[false, false]]);
				expect(stream.wholeSessionRead).toBe(false);
			}
			// The same bytes read outside Hindsight are the fourth surface: counted.
			const counted = await fromZero(2);
			expect(counted.failures).toEqual([]);
			expect(counted.reads.map(read => [read.cause, read.whole, read.allowed])).toEqual([
				["other-pre-cut", true, true],
			]);
			expect(counted.wholeSessionRead).toBe(true);
		});
	});

	it("leaves a header or lease call inside a Hindsight operation to its own window past the cut", async () => {
		await fixture(async (input, bytes, _lines, root) => {
			const opened = [...input.events];
			const { compaction } = input.stop;
			for (const [purpose, exempt] of [
				["lease-header", "lease-claim"],
				["open-header", "header"],
			] as const) {
				const state = path.join(root, `${purpose}.json`);
				await Bun.write(state, JSON.stringify({ state: null, purpose }));
				const reading = (window: ByteRange, returned: ByteRange): Promise<ReplayAccounting> => {
					const events: ReplayEvent[] = [
						...opened,
						{
							...base,
							order: 3,
							operation: 2,
							parentOperation: 1,
							kind: "operation",
							point: "begin",
							name: `storage.${purpose}`,
							snapshotFile: state,
						},
					];
					read(events, bytes, window, 1, 2, returned);
					finish(events);
					input.events = events;
					return accountReplay(input);
				};
				const whole = { start: 0, bytes: input.stop.end };
				const header = await reading(whole, whole);
				expect(header.failures).toEqual([]);
				expect(header.reads.map(read => [read.cause, read.exempt])).toEqual([[purpose, exempt]]);
				const outside = await reading({ start: 0, bytes: compaction.start }, compaction);
				expect(outside.failures.map(failure => failure.code)).toEqual(["yielded-range-outside-permission"]);
				expect(outside.reads.map(read => [read.cause, read.exempt])).toEqual([["unpermitted-after-cut", exempt]]);
			}
		});
	});

	it("sets aside a patch or prune record in the stretch, not one before the position whose target lies in it", async () => {
		const prune = (id: string) => ({
			type: "custom",
			id,
			customType: "tool_result_prune",
			data: { results: [{ entryId: "late" }] },
		});
		const held = {
			type: "message",
			id: "held",
			message: { role: "assistant", content: [{ type: "text", text: "held" }] },
		};
		const marker = {
			type: "custom",
			id: "newer-marker",
			customType: "hindsight_retain",
			data: { version: 1, scope: "scope", lastEntryId: "held" },
		};
		const late = { type: "message", id: "late", message: { role: "user", content: "late" } };
		await fixture(
			async (input, bytes, lines) => {
				const line = (id: string): ReplayLine => lines.find(item => item.id === id)!;
				input.stop.position = {
					position: { kind: "entry", id: "held", line: line("held") },
					rawPosition: { kind: "entry", id: "held" },
					markerId: "newer-marker",
					pendingId: null,
					unfinishedId: null,
				};
				const opened = [...input.events];
				const reading = async (id: string): Promise<ReplayAccounting> => {
					const events: ReplayEvent[] = [...opened];
					read(events, bytes, line(id));
					for (const event of events) if (event.kind === "storage") event.method = "readBytesRange";
					finish(events);
					input.events = events;
					return accountReplay(input);
				};
				const inside = await reading("inside");
				expect(inside.failures).toEqual([]);
				expect(inside.reads.map(read => [read.cause, read.exempt])).toEqual([["mutation-line", "set-aside"]]);
				const before = await reading("before");
				expect(before.failures.map(failure => failure.code)).toEqual(["yielded-range-outside-permission"]);
				expect(before.reads[0]!.exempt).toBeUndefined();
			},
			[prune("before"), held, marker, late, prune("inside")],
		);
	});

	it("holds a set-aside call's bytes past the cut to its own record", async () => {
		// A prune in the stretch that names the cut's line sets that line aside, a range past the cut.
		const prune = {
			type: "custom",
			id: "prune",
			customType: "tool_result_prune",
			data: { results: [{ entryId: "cut" }] },
		};
		await fixture(
			async (input, bytes, lines) => {
				const line = (id: string): ReplayLine => lines.find(item => item.id === id)!;
				const opened = [...input.events];
				const reading = async (requested: ByteRange, returned: ByteRange): Promise<ReplayAccounting> => {
					const events: ReplayEvent[] = [...opened];
					read(events, bytes, requested, 1, 1, returned);
					for (const event of events) if (event.kind === "storage") event.method = "readBytesRange";
					finish(events);
					input.events = events;
					return accountReplay(input);
				};
				const inside = await reading(line("cut"), line("cut"));
				expect(inside.failures).toEqual([]);
				expect(inside.reads.map(read => read.exempt)).toEqual(["set-aside"]);
				for (const requested of [line("prune"), line("cut")]) {
					const outside = await reading(requested, input.stop.compaction);
					expect(outside.failures.map(failure => failure.code)).toEqual(["yielded-range-outside-permission"]);
					expect(outside.reads.map(read => [read.cause, read.allowed, read.exempt])).toEqual([
						["unpermitted-after-cut", false, "set-aside"],
					]);
				}
			},
			[prune],
		);
	});

	it("posts blob-table rows by content digest outside the transcript ranges, and fails one that carries a payload", async () => {
		await fixture(async (input, bytes, lines) => {
			const events = input.events as ReplayEvent[];
			read(events, bytes, { start: lines[2]!.start, bytes: input.stop.cut.start - lines[2]!.start });
			finish(events);
			await database(input, bytes, lines);
			const before = await accountReplay(input);
			expect(before.failures).toEqual([]);
			const order = events.at(-1)!.order;
			const blob = { digest: digest("blob"), bytes: 4 };
			const statement: DatabaseEvent = {
				...base,
				order: order + 1,
				kind: "database",
				point: "statement",
				connection: 2,
				execution: 1,
				reservation: 2,
				ordinal: 1,
				joinTag: "reservation:2",
				backendPid: 11,
				sqlDigest: digest("blobs"),
				queryKind: "readBlobs",
				path: null,
			};
			const rows: DatabaseEvent[] = [0, 1].map(row => ({
				...statement,
				order: order + 2 + row,
				point: "row",
				row,
				source: "blob",
				blob,
			}));
			events.push(statement, ...rows, { ...statement, order: order + 4, point: "end" });
			const fetched = await accountReplay(input);
			expect(fetched.failures).toEqual([]);
			expect(fetched.blobFetches).toEqual([{ ...blob, fetches: 2 }]);
			expect(fetched.databasePayloadBytes).toBe(before.databasePayloadBytes);
			rows[1]!.payloads = [{ column: "content", range: { start: 0, bytes: 4 }, digest: blob.digest, wireBytes: 4 }];
			expect((await accountReplay(input)).failures.map(failure => failure.code)).toEqual(["database-row-opaque"]);
		});
	});
});

/** A retain record of the earlier mode, recorded before the stop and left unfinished, through the held position. */
const unfinishedRetain = {
	type: "custom",
	id: "unfinished",
	customType: "hindsight_retain_pending",
	data: {
		version: 1,
		scopeCodes: codes("scope"),
		lastEntryCodes: codes("position"),
		firstEntryCodes: codes("padding"),
		transcriptParts: ["old"],
		sourceTime: 0,
		documentTime: 0,
		sessionIdCodes: codes("session"),
	},
};

it("gives the unfinished completion its own once budget, then starts the own append at the completion position", async () => {
	await fixture(
		async (input, bytes, lines, root) => {
			input.stop.position.pendingId = "unfinished";
			input.stop.position.unfinishedId = "unfinished";
			const events = input.events as ReplayEvent[];
			const operation = events[0]!;
			if (operation.kind !== "operation") throw new Error("fixture operation");
			await Bun.write(
				operation.queryFile!,
				JSON.stringify({ scope: "scope", completing: { pendingEntryId: "unfinished", lastEntryId: "position" } }),
			);
			const range = { start: lines[2]!.start, bytes: input.stop.cut.start - lines[2]!.start };
			read(events, bytes, range);
			const entry = {
				type: "custom",
				id: "completed",
				customType: "hindsight_retain",
				data: { version: 1, scope: "scope", lastEntryId: "position" },
			};
			const line = new TextEncoder().encode(`${JSON.stringify(entry)}\n`);
			const file = path.join(root, "completed.jsonl");
			await Bun.write(file, line);
			events.push({
				...base,
				order: 6,
				kind: "write",
				point: "entry",
				entryFile: file,
				entryId: "completed",
				turnOwned: false,
				stored: {
					id: "completed",
					index: lines.length - 1,
					start: bytes.length,
					bytes: line.length,
					digest: digest(line),
				},
			});
			events.push({
				...base,
				order: 7,
				operation: 2,
				kind: "operation",
				point: "begin",
				name: "readReducerWindow",
				reducer: "core.memory-transcript",
				queryFile: path.join(root, "own.json"),
				snapshotFile: operation.snapshotFile,
			});
			await Bun.write(path.join(root, "own.json"), JSON.stringify({ scope: "scope", append: { everyNTurns: 1 } }));
			read(events, bytes, range, 2, 2);
			finish(events);
			const baseline = await accountReplay(input);
			expect(baseline.failures).toEqual([]);
			expect(baseline.reads.map(read => read.cause)).toEqual(["unfinished-stream", "position-stream"]);
			expect(new Set(baseline.reads.map(read => read.appendEpoch)).size).toBe(2);
			const writeAt = events.findIndex(event => event.kind === "write");
			events.splice(writeAt, 1);
			expect((await accountReplay(input)).failures.map(failure => failure.code)).toContain("yielded-line-repeated");
		},
		[unfinishedRetain],
	);
});

it("starts the own append's budgets when the operation that holds the completion marker ends, before the store commits it", async () => {
	await fixture(
		async (input, bytes, lines, root) => {
			input.stop.position.pendingId = "unfinished";
			input.stop.position.unfinishedId = "unfinished";
			const events = input.events as ReplayEvent[];
			const operation = events[0]!;
			if (operation.kind !== "operation") throw new Error("fixture operation");
			const range = { start: lines[2]!.start, bytes: input.stop.cut.start - lines[2]!.start };
			read(events, bytes, range);
			const marker = {
				type: "custom",
				id: "completed",
				customType: "hindsight_retain",
				data: { version: 1, scope: "scope", lastEntryId: "position" },
			};
			const line = new TextEncoder().encode(`${JSON.stringify(marker)}\n`);
			const file = path.join(root, "completed.jsonl");
			await Bun.write(file, line);
			const append = { ...base, operation: 3, kind: "operation" as const, name: "SessionManager.appendCustomEntry" };
			events.push({ ...append, order: 6, point: "begin" }, { ...append, order: 7, point: "end" });
			events.push({
				...base,
				order: 8,
				operation: 2,
				kind: "operation",
				point: "begin",
				name: "readReducerWindow",
				reducer: "core.memory-transcript",
				queryFile: operation.queryFile,
				snapshotFile: operation.snapshotFile,
			});
			read(events, bytes, range, 2, 2);
			const ownRead = storageBegin(events, 2).order;
			events.push({
				...base,
				order: ownRead + 0.05,
				operation: 3,
				kind: "write",
				point: "entry",
				entryFile: file,
				entryId: "completed",
				turnOwned: true,
				stored: {
					id: "completed",
					index: lines.length - 1,
					start: bytes.length,
					bytes: line.length,
					digest: digest(line),
				},
			});
			finish(events);
			await database(input, bytes, lines);
			await database(input, bytes, lines, false, 2);
			const baseline = await accountReplay(input);
			expect(baseline.failures).toEqual([]);
			expect(baseline.reads.map(read => read.cause)).toEqual(["unfinished-stream", "position-stream"]);
			expect(new Set(baseline.reads.map(read => read.appendEpoch)).size).toBe(2);
			// The marker enters the session only after the own append's read began, so that read is still the finish's.
			for (const event of events)
				if (event.kind === "operation" && event.operation === 3) event.order += ownRead - 6 + 0.01;
			events.sort((left, right) => left.order - right.order);
			const control = (await accountReplay(input)).failures.map(failure => failure.code);
			expect(control).toContain("yielded-line-repeated");
			expect(control).toContain("database-stretch-part-repeated");
		},
		[unfinishedRetain],
	);
});

it("permits independently intersecting leading and terminal parts but fails the next disjoint page row", async () => {
	await fixture(async (input, bytes, lines) => {
		const events = input.events as ReplayEvent[];
		read(events, bytes, { start: lines[2]!.start, bytes: 1 });
		finish(events);
		await database(input, bytes, lines);
		for (const event of events) if (event.kind === "database") event.queryKind = "readParts";
		const baseline = await accountReplay(input);
		expect(baseline.failures).toEqual([]);
		expect(baseline.boundaryBytes).toBe(lines[2]!.bytes - 1);
		const statement = events.find(
			(event): event is DatabaseEvent => event.kind === "database" && event.point === "statement",
		)!;
		events.push({
			...statement,
			point: "row",
			order: 3.8,
			row: 1,
			source: "part",
			partStart: lines[3]!.start,
			partStoredBytes: lines[3]!.bytes,
			payloads: [{ column: "content", range: lines[3]!, digest: lines[3]!.digest, wireBytes: lines[3]!.bytes }],
		});
		events.sort((left, right) => left.order - right.order);
		expect((await accountReplay(input)).failures.map(failure => failure.code)).toContain(
			"database-part-outside-permission",
		);
	});
});

it("returns a part holding a boundary between the head's 16 MiB stream windows once to each, not to smaller windows or a window twice", async () => {
	await fixture(
		async (input, bytes, lines) => {
			const events = input.events as ReplayEvent[];
			const opened = [...events];
			input.stop.walk = [walkWindow(input.stop.end, 512 * KiB)];
			const position = lines[2]!;
			const cut = input.stop.cut.start;
			const failures = async (windows: ByteRange[]): Promise<string[]> => {
				events.splice(0, events.length, ...opened);
				windows.forEach((window, at) => read(events, bytes, window, at + 1));
				finish(events);
				for (let readId = 1; readId <= windows.length; readId++) await database(input, bytes, lines, false, readId);
				for (const event of events) if (event.kind === "database") event.queryKind = "readParts";
				return (await accountReplay(input)).failures.map(failure => failure.code);
			};
			const head = [
				{ start: position.start, bytes: 16 * MiB },
				{ start: position.start + 16 * MiB, bytes: cut - position.start - 16 * MiB },
			];
			expect(await failures(head)).toEqual([]);
			const smaller = await failures([
				{ start: position.start, bytes: 8 * MiB },
				{ start: position.start + 8 * MiB, bytes: 8 * MiB },
				head[1]!,
			]);
			expect(smaller).toContain("database-stretch-part-repeated");
			expect(smaller).not.toContain("yielded-line-repeated");
			expect(await failures([...head, head[1]!])).toContain("database-stretch-part-repeated");
		},
		[bulk("bulk", 16 * MiB + 600_000)],
	);
});

it("counts stream duplicates in returned stored bytes, from the session row's content as from parts", async () => {
	await fixture(async (input, bytes, lines) => {
		const events = input.events as ReplayEvent[];
		const position = lines[2]!;
		const cut = input.stop.cut;
		const windows = [
			{ start: position.start, bytes: 3 },
			{ start: position.start + 3, bytes: 3 },
			{ start: position.start + 6, bytes: cut.start - position.start - 6 },
		];
		windows.forEach((window, at) => read(events, bytes, window, at + 1));
		for (const event of events) if (event.kind === "storage") event.method = "readBytesRange";
		finish(events);
		input.backend = "postgres";
		input.partLayoutFile = path.join(input.manifest.runDir, "parts.json");
		const content = {
			path: "session",
			start: 0,
			bytes: cut.start,
			digest: digest(bytes.subarray(0, cut.start)),
			source: "session-content",
		};
		const tail = lines
			.filter(line => line.start >= cut.start)
			.map(line => ({ path: "session", start: line.start, bytes: line.bytes, digest: line.digest, source: "part" }));
		await Bun.write(input.partLayoutFile, JSON.stringify({ version: 1, parts: [content, ...tail] }));
		const project = (readId: number, range: ByteRange, execution: number): DatabaseEvent[] => {
			const begin = storageBegin(events, readId);
			begin.joinTag = `read:${readId}`;
			const statement: DatabaseEvent = {
				...base,
				operation: begin.operation,
				order: begin.order + 0.1 + execution / 1000,
				kind: "database",
				point: "statement",
				connection: 1,
				execution,
				reservation: 1,
				ordinal: execution,
				joinTag: begin.joinTag,
				backendPid: 10,
				readId,
				sqlDigest: digest("range"),
				queryKind: "readRange",
				path: "session",
				bounds: { offset: range.start, end: range.start + range.bytes },
			};
			const payload = {
				column: "bytes" as const,
				range,
				digest: digest(bytes.subarray(range.start, range.start + range.bytes)),
				wireBytes: range.bytes,
			};
			return [
				statement,
				{
					...statement,
					order: statement.order + 0.2,
					point: "row",
					row: 0,
					source: "session-content",
					payloads: [payload],
				},
				{ ...statement, order: statement.order + 0.5, point: "end" },
			];
		};
		const sql = async (calls: ByteRange[][]): Promise<string[]> => {
			events.splice(0, events.length, ...events.filter(event => event.kind !== "database"));
			calls.forEach((ranges, at) =>
				ranges.forEach((range, call) => events.push(...project(at + 1, range, (at + 1) * 10 + call))),
			);
			events.sort((left, right) => left.order - right.order);
			return (await accountReplay(input)).failures.map(failure => failure.code);
		};
		expect(await sql(windows.map(window => [window]))).toEqual([]);
		const wider = { start: windows[1]!.start - 1, bytes: windows[1]!.bytes + 1 };
		storageBegin(events, 2).requested = wider;
		const crossCall = await sql([[windows[0]!], [wider], [windows[2]!]]);
		expect(crossCall).toContain("database-stretch-part-repeated");
		expect(crossCall).not.toContain("database-part-outside-permission");
		expect(crossCall).not.toContain("yielded-line-repeated");
		storageBegin(events, 2).requested = windows[1]!;
		expect(await sql([[windows[0]!], [windows[1]!, windows[1]!], [windows[2]!]])).toEqual([
			"database-part-repeated-in-call",
		]);
		expect((await accountReplay(input)).reads[1]!.calls?.[1]?.repeatedParts).toBe(1);
	});
});

it("fails as unassigned, not by range, a whole-session fetch outside every storage call before the first walk call that answers the walk and the stretch", async () => {
	await fixture(async (input, bytes, lines, root) => {
		const events = input.events as ReplayEvent[];
		const size = input.stop.end;
		input.stop.walk = [walkWindow(size, 512 * KiB)];
		const headerState = path.join(root, "header-state.json");
		await Bun.write(headerState, JSON.stringify({ state: null, purpose: "open-header" }));
		events.push({
			...base,
			order: 3,
			operation: 3,
			phase: "open",
			kind: "operation",
			point: "begin",
			name: "readSessionHead",
			snapshotFile: headerState,
		});
		read(events, bytes, { start: 0, bytes: 4096 }, 10, 3);
		await walkOperation(events, root);
		read(events, bytes, walkRequest(size, 512 * KiB), 11, 2);
		events.push({
			...base,
			order: events.at(-1)!.order + 1,
			kind: "open",
			path: "partial",
			recordId: "compaction",
			cutId: "cut",
			cause: "record",
		});
		read(events, bytes, { start: lines[2]!.start, bytes: input.stop.cut.start - lines[2]!.start }, 12);
		finish(events);
		for (const readId of [10, 11, 12]) await database(input, bytes, lines, false, readId);
		for (const event of events) if (event.kind === "database" && event.readId === 10) event.queryKind = "readParts";
		const baseline = await accountReplay(input);
		expect(baseline.failures).toEqual([]);
		expect(baseline.reads.map(item => item.exempt)).toEqual(["header", "walk", undefined]);
		const storage = structuredClone(events.filter(event => event.kind === "storage"));
		events.splice(0, events.length, ...events.filter(event => event.kind !== "database" || event.readId === 10));
		const headerEnd = storageBegin(events, 10).order + 2;
		const statement: DatabaseEvent = {
			...base,
			operation: 3,
			order: headerEnd + 0.1,
			kind: "database",
			point: "statement",
			connection: 2,
			execution: 1,
			reservation: 2,
			ordinal: 1,
			joinTag: "reservation:2",
			backendPid: 20,
			sqlDigest: digest("whole"),
			queryKind: "readFull",
			path: "session",
		};
		const whole: DatabaseEvent[] = [
			statement,
			...lines.map((line, row): DatabaseEvent => ({
				...statement,
				order: headerEnd + 0.2 + row / 100,
				point: "row",
				row,
				source: line.start === 0 ? "session-content" : "part",
				partStart: line.start,
				partStoredBytes: line.bytes,
				payloads: [
					{
						column: "content",
						range: { start: line.start, bytes: line.bytes },
						digest: line.digest,
						wireBytes: line.bytes,
					},
				],
			})),
			{ ...statement, order: headerEnd + 0.9, point: "end" },
		];
		events.push(...whole);
		events.sort((left, right) => left.order - right.order);
		const control = await accountReplay(input);
		const unassigned = control.failures.map(failure => failure.code);
		expect(unassigned).toContain("database-read-join-missing");
		expect(unassigned).toContain("database-yielded-reconciliation");
		expect(unassigned).not.toContain("database-part-outside-permission");
		expect(events.filter(event => event.kind === "storage")).toEqual(storage);
		expect(control.yieldedBytes).toBe(baseline.yieldedBytes);
		const walkBegin = storageBegin(events, 11).order;
		for (const event of whole)
			Object.assign(event, {
				readId: 11,
				joinTag: "read:11",
				operation: 2,
				order: event.order - headerEnd + walkBegin,
			});
		events.sort((left, right) => left.order - right.order);
		const attributed = (await accountReplay(input)).failures.map(failure => failure.code);
		expect(attributed).toContain("database-part-outside-permission");
		expect(attributed).not.toContain("database-read-join-missing");
	}, walkEntries);
});

it("derives exact SQL projections from the bound window, row order and seeded part lengths, and fails one bound with no start or end", async () => {
	await fixture(async (input, bytes, lines) => {
		const events = input.events as ReplayEvent[];
		const position = lines[2]!;
		read(events, bytes, { start: position.start + 1, bytes: 2 });
		finish(events);
		await database(input, bytes, lines);
		const statement = events.find(
			(event): event is DatabaseEvent => event.kind === "database" && event.point === "statement",
		)!;
		events.push({
			...statement,
			point: "row",
			order: statement.order + 0.001,
			row: 0,
			source: "session-content",
			payloads: [
				{ column: "bytes", range: { start: position.start + 1, bytes: 0 }, digest: digest(""), wireBytes: 2 },
			],
		});
		for (const event of events)
			if (event.kind === "database" && event.point === "row" && event.source === "part") event.row = 1;
		events.sort((left, right) => left.order - right.order);
		const window = { offset: position.start + 1, end: position.start + 3 };
		for (const event of events)
			if (event.kind === "database") {
				event.queryKind = "readRange";
				event.bounds = window;
				if (event.point === "row") {
					event.partStart = undefined;
					event.partStoredBytes = undefined;
					if (event.source === "part")
						event.payloads = [
							{
								column: "bytes",
								range: { start: position.start + 1, bytes: 2 },
								digest: digest(bytes.subarray(position.start + 1, position.start + 3)),
								wireBytes: 6,
							},
						];
				}
			}
		const baseline = await accountReplay(input);
		expect(baseline.failures).toEqual([]);
		expect(baseline.databaseSessionFetches).toBe(1);
		expect(baseline.databaseMetadataRows).toBe(0);
		statement.bounds = { offset: window.offset, take: 2 };
		expect((await accountReplay(input)).failures).toEqual([]);
		// The storage call asked for this same window: what the statement did not bind is not taken from that request.
		for (const unbound of [{ end: window.end, take: 2 }, { offset: window.offset }]) {
			statement.bounds = unbound;
			expect((await accountReplay(input)).failures.map(failure => failure.code)).toContain(
				"database-projection-bounds-missing",
			);
		}
		statement.bounds = window;
		const row = events.find(
			(event): event is DatabaseEvent =>
				event.kind === "database" && event.point === "row" && event.source === "part",
		)!;
		row.payloads![0]!.range.start++;
		expect((await accountReplay(input)).failures.map(failure => failure.code)).toContain(
			"database-projection-mismatch",
		);
	});
});

it("counts ordinary exact-range calls in the append's SQL duplicate budget even when their duplicate payload is discarded", async () => {
	await fixture(async (input, bytes, lines) => {
		const events = input.events as ReplayEvent[];
		const range = { start: lines[2]!.start, bytes: input.stop.cut.start - lines[2]!.start };
		read(events, bytes, range);
		read(events, bytes, range, 2);
		finish(events);
		for (const event of events) if (event.kind === "storage") event.method = "readBytesRange";
		const duplicateYield = events.findIndex(
			event => event.kind === "storage" && event.point === "yield" && event.readId === 2,
		);
		events.splice(duplicateYield, 1);
		await database(input, bytes, lines);
		const yields = (): StorageEvent[] =>
			events.filter((event): event is StorageEvent => event.kind === "storage" && event.point === "yield");
		const baselineBytes = yields().map(event => event.returned);
		await database(input, bytes, lines, false, 2);
		const control = await accountReplay(input);
		expect(control.failures.map(failure => failure.code)).toContain("database-stretch-part-repeated");
		expect(control.failures.map(failure => failure.code)).not.toContain("yielded-line-repeated");
		expect(yields().map(event => event.returned)).toEqual(baselineBytes);
	});
});

it("does not charge a separately permitted named-line call to the ordinary SQL stretch budget", async () => {
	await fixture(async (input, bytes, lines, root) => {
		const events = input.events as ReplayEvent[];
		const operation = events[0]!;
		if (operation.kind !== "operation") throw new Error("fixture operation");
		await Bun.write(
			path.join(root, "state.json"),
			JSON.stringify({
				state: { items: { position: { line: lines[2] } } },
				purpose: "hindsight",
				appendEpoch: "own",
			}),
		);
		read(events, bytes, lines[2]!);
		for (const event of events) if (event.kind === "storage") event.method = "readBytesRange";
		read(events, bytes, { start: lines[2]!.start, bytes: input.stop.cut.start - lines[2]!.start }, 2);
		finish(events);
		await database(input, bytes, lines);
		await database(input, bytes, lines, false, 2);
		const baseline = await accountReplay(input);
		expect(baseline.failures).toEqual([]);
		expect(baseline.reads.map(read => read.cause)).toEqual(["named-lines", "position-stream"]);
		expect(baseline.reads.map(read => read.exempt)).toEqual(["named-line", undefined]);
		await Bun.write(operation.snapshotFile!, JSON.stringify({ state: {}, purpose: "hindsight", appendEpoch: "own" }));
		const control = await accountReplay(input);
		expect(control.failures.map(failure => failure.code)).toContain("database-stretch-part-repeated");
		expect(control.reads.map(read => read.exempt)).toEqual([undefined, undefined]);
	});
});

it("keeps a counted document-claims call outside the ordinary yielded and SQL stretch budgets", async () => {
	const claim = {
		type: "custom",
		id: "claim",
		customType: "hindsight_append_pending",
		data: {
			version: 1,
			scopeCodes: codes("scope"),
			documentCodes: codes("doc"),
			operationCodes: codes("op"),
			lastEntryCodes: codes("position"),
			parts: ["claim"],
			entities: [],
		},
	};
	const marker = {
		type: "custom",
		id: "settled",
		customType: "hindsight_append",
		data: {
			version: 1,
			scopeCodes: codes("scope"),
			documentCodes: codes("doc"),
			lastOperationCodes: codes("op"),
			lastEntryCodes: codes("position"),
			refused: false,
			replaceNext: false,
			openOperationCodes: [],
			entities: [],
			entityClaims: 1,
		},
	};
	await fixture(
		async (input, bytes, lines, root) => {
			input.stop.position.markerId = "settled";
			input.stop.position.pendingId = "claim";
			const events = input.events as ReplayEvent[];
			await Bun.write(
				path.join(root, "query.json"),
				JSON.stringify({
					scope: "scope",
					documentId: "doc",
					documentText: true,
					documentRequest: { replace: true, parts: [], entities: [] },
				}),
			);
			const first = lines.find(line => line.id === "claim")!;
			read(events, bytes, { start: first.start, bytes: input.stop.cut.start - first.start });
			const query = path.join(root, "ordinary.json");
			await Bun.write(query, JSON.stringify({ scope: "scope", append: { everyNTurns: 1 } }));
			events.push({
				...base,
				order: 6,
				operation: 2,
				kind: "operation",
				point: "begin",
				name: "readReducerWindow",
				reducer: "core.memory-transcript",
				queryFile: query,
				snapshotFile: path.join(root, "state.json"),
			});
			read(events, bytes, { start: lines[2]!.start, bytes: input.stop.cut.start - lines[2]!.start }, 2, 2);
			finish(events);
			await database(input, bytes, lines);
			await database(input, bytes, lines, false, 2);
			const baseline = await accountReplay(input);
			expect(baseline.failures).toEqual([]);
			expect(baseline.wholeSessionRead).toBe(true);
			expect(baseline.reads.map(read => read.cause)).toEqual(["document-claims", "position-stream"]);
			expect(baseline.reads.map(read => read.exempt)).toEqual(["counted", undefined]);
			await Bun.write(path.join(root, "query.json"), JSON.stringify({ scope: "scope", append: { everyNTurns: 1 } }));
			expect((await accountReplay(input)).failures.map(failure => failure.code)).toContain(
				"database-stretch-part-repeated",
			);
		},
		[claim, marker],
	);
});

it("requires the query of every SessionManager reducer read of the memory transcript", async () => {
	for (const name of SESSION_REDUCER_READS)
		await fixture(async (input, bytes, lines) => {
			const events = input.events as ReplayEvent[];
			const opened = events[0] as OperationEvent;
			opened.name = name;
			delete opened.queryFile;
			read(events, bytes, { start: lines[2]!.start, bytes: input.stop.cut.start - lines[2]!.start });
			finish(events);
			await database(input, bytes, lines);
			expect({ name, codes: (await accountReplay(input)).failures.map(failure => failure.code) }).toMatchObject({
				name,
				codes: expect.arrayContaining(["memory-query-missing"]),
			});
		});
});

it("does not spend ordinary byte or part budgets on an explicitly linked stream-mismatch fallback call", async () => {
	await fixture(async (input, bytes, lines) => {
		const events = input.events as ReplayEvent[];
		const range = { start: lines[2]!.start, bytes: input.stop.cut.start - lines[2]!.start };
		events.push({ ...base, order: 3, kind: "status", name: "stream-mismatch", ok: false, errorId: 7 });
		read(events, bytes, range);
		const fallback = events.find(
			(event): event is StorageEvent => event.kind === "storage" && event.point === "begin",
		)!;
		fallback.causeErrorId = 7;
		read(events, bytes, range, 2);
		finish(events);
		await database(input, bytes, lines);
		await database(input, bytes, lines, false, 2);
		const baseline = await accountReplay(input);
		expect(baseline.reads.map(read => read.cause)).toEqual(["stream-mismatch", "position-stream"]);
		expect(baseline.reads.map(read => read.exempt)).toEqual(["counted", undefined]);
		expect(baseline.failures.map(failure => failure.code)).not.toContain("database-stretch-part-repeated");
		expect(baseline.failures.map(failure => failure.code)).not.toContain("yielded-line-repeated");
		fallback.causeErrorId = undefined;
		const control = await accountReplay(input);
		expect(control.failures.map(failure => failure.code)).toContain("database-stretch-part-repeated");
		expect(control.failures.map(failure => failure.code)).toContain("yielded-line-repeated");
	});
});

it("accounts a counted whole read's row past its requested end as that whole read, and refuses it to an ordinary stream", async () => {
	await fixture(async (input, bytes, lines) => {
		const opened = [...input.events];
		/** `stream` as read 1, its statement also returning the part after its requested end: the cut's line. */
		const accounted = async (stream: (events: ReplayEvent[]) => void) => {
			const events = [...opened];
			stream(events);
			finish(events);
			input.events = events;
			await database(input, bytes, lines);
			// An unbounded read's statement returns the parts stored after its request was taken.
			const last = events.findLast(
				(event): event is DatabaseEvent => event.kind === "database" && event.point === "row",
			)!;
			const after = input.stop.cut;
			events.push({
				...last,
				order: last.order + 0.001,
				row: last.row! + 1,
				source: "part",
				partStart: after.start,
				partStoredBytes: after.bytes,
				payloads: [
					{
						column: "content",
						range: { start: after.start, bytes: after.bytes },
						digest: digest(bytes.subarray(after.start, after.start + after.bytes)),
						wireBytes: after.bytes,
					},
				],
			});
			events.sort((left, right) => left.order - right.order);
			for (const event of events) if (event.kind === "database") event.queryKind = "readParts";
			return accountReplay(input);
		};
		const whole = await accounted(events => headRead(events, bytes, input.stop));
		expect(whole.failures).toEqual([]);
		expect(whole.reads.map(read => [read.cause, read.whole, read.allowed])).toEqual([
			["stream-mismatch", true, true],
		]);
		const ordinary = await accounted(events =>
			read(events, bytes, { start: lines[2]!.start, bytes: input.stop.cut.start - lines[2]!.start }),
		);
		expect(ordinary.failures.map(failure => failure.code)).toEqual(["database-part-outside-permission"]);
	});
});

it("joins batched lookup heads by each requested path instead of the batch placeholder", async () => {
	await fixture(async (input, bytes, lines, root) => {
		const events = input.events as ReplayEvent[];
		const operation = events[0]!;
		if (operation.kind !== "operation") throw new Error("fixture operation");
		operation.reducer = undefined;
		operation.queryFile = undefined;
		await Bun.write(path.join(root, "state.json"), JSON.stringify({ state: {}, purpose: "lookup-header" }));
		read(events, bytes, lines[0]!);
		finish(events);
		const begin = events.find((event): event is StorageEvent => event.kind === "storage" && event.point === "begin")!;
		begin.path = "multiple-paths";
		begin.paths = ["session"];
		for (const event of events) if (event.kind === "storage") event.method = "readStoredHeads";
		await database(input, bytes, lines);
		for (const event of events)
			if (event.kind === "database") {
				event.queryKind = "readHeads";
				event.bounds = { prefix: lines[0]!.bytes };
				for (const payload of event.payloads ?? []) payload.column = "head";
			}
		const baseline = await accountReplay(input);
		expect(baseline.failures).toEqual([]);
		expect(baseline.databaseSessionFetches).toBe(1);
		expect(baseline.reads[0]!.cause).toBe("lookup-header");
		const row = events.find((event): event is DatabaseEvent => event.kind === "database" && event.point === "row")!;
		row.path = "unlisted";
		expect((await accountReplay(input)).failures.map(failure => failure.code)).toContain("database-path-mismatch");
		row.path = "foreign";
		begin.paths!.push("foreign");
		const unknown = await accountReplay(input);
		expect(unknown.failures.map(failure => failure.code)).toContain("database-part-layout-mismatch");
	});
});

it("never grants a Hindsight stream a batched path exception", async () => {
	await fixture(async (input, bytes, lines) => {
		const events = input.events as ReplayEvent[];
		read(events, bytes, { start: lines[2]!.start, bytes: input.stop.cut.start - lines[2]!.start });
		finish(events);
		const begin = events.find((event): event is StorageEvent => event.kind === "storage" && event.point === "begin")!;
		begin.paths = ["session"];
		await database(input, bytes, lines);
		expect((await accountReplay(input)).failures.map(failure => failure.code)).toContain(
			"storage-batch-not-authorized",
		);
	});
});

it("joins SQL rows that the storage backend's own method runs beneath the storage call, not under another operation", async () => {
	await fixture(async (input, bytes, lines) => {
		const events = input.events as ReplayEvent[];
		read(events, bytes, { start: lines[2]!.start, bytes: input.stop.cut.start - lines[2]!.start });
		finish(events);
		await database(input, bytes, lines);
		const backend: ReplayEvent = {
			...base,
			order: storageBegin(events, 1).order + 0.05,
			operation: 2,
			parentOperation: 1,
			kind: "operation",
			point: "begin",
			name: "SqlSessionStorageBackend.readChunks",
		};
		events.push(backend);
		events.sort((left, right) => left.order - right.order);
		for (const event of events) if (event.kind === "database") event.operation = 2;
		expect((await accountReplay(input)).failures).toEqual([]);
		backend.parentOperation = undefined;
		expect((await accountReplay(input)).failures.map(failure => failure.code)).toContain(
			"database-read-join-missing",
		);
	});
});

it("does not count an empty session-row projection inside a later part of the same call as a repeat", async () => {
	await fixture(async (input, bytes, lines) => {
		const events = input.events as ReplayEvent[];
		const from = lines[2]!.start + 1;
		read(events, bytes, { start: from, bytes: input.stop.cut.start - from });
		finish(events);
		await database(input, bytes, lines);
		const begin = storageBegin(events, 1);
		const statement: DatabaseEvent = {
			...base,
			order: begin.order + 0.01,
			kind: "database",
			point: "statement",
			connection: 1,
			execution: 9,
			reservation: 1,
			ordinal: 9,
			joinTag: begin.joinTag!,
			backendPid: 10,
			readId: 1,
			sqlDigest: digest("start"),
			queryKind: "readChunksStart",
			path: "session",
			bounds: { offset: from, take: input.stop.cut.start - from },
		};
		events.push(
			statement,
			{
				...statement,
				order: begin.order + 0.02,
				point: "row",
				row: 0,
				source: "session-content",
				partStart: 0,
				payloads: [{ column: "head", range: { start: from, bytes: 0 }, digest: digest(""), wireBytes: 0 }],
			},
			{ ...statement, order: begin.order + 0.03, point: "end" },
		);
		events.sort((left, right) => left.order - right.order);
		expect((await accountReplay(input)).failures).toEqual([]);
		const row = events.find(
			(event): event is DatabaseEvent =>
				event.kind === "database" && event.point === "row" && event.partStart === lines[2]!.start,
		)!;
		const repeated = { ...row, execution: 10, ordinal: 10 };
		events.push(
			{ ...repeated, order: row.order + 0.001, point: "statement" },
			{ ...repeated, order: row.order + 0.002, row: 0 },
			{ ...repeated, order: row.order + 0.003, point: "end" },
		);
		events.sort((left, right) => left.order - right.order);
		expect((await accountReplay(input)).failures.map(failure => failure.code)).toContain(
			"database-part-repeated-in-call",
		);
	});
});

it("places a size probe's empty read from past the stored end at that end", async () => {
	await fixture(async (input, _bytes, lines) => {
		const events = input.events as ReplayEvent[];
		const atEnd = { start: input.stop.end, bytes: 0 };
		const begin: StorageEvent = {
			...base,
			order: 3,
			kind: "storage",
			point: "begin",
			readId: 1,
			method: "readTextFrom",
			path: "session",
			requested: atEnd,
			claimId: 1,
			joinTag: "read:1",
		};
		const statement: DatabaseEvent = {
			...base,
			order: 3.1,
			kind: "database",
			point: "statement",
			connection: 1,
			execution: 1,
			reservation: 1,
			ordinal: 1,
			joinTag: "read:1",
			backendPid: 10,
			readId: 1,
			sqlDigest: digest("from"),
			queryKind: "readFrom",
			path: "session",
			bounds: { offset: Number.MAX_SAFE_INTEGER, end: Number.MAX_SAFE_INTEGER, take: 0 },
		};
		const payload = { column: "bytes" as const, range: atEnd, digest: digest(""), wireBytes: 0 };
		const row: DatabaseEvent = {
			...statement,
			order: 3.2,
			point: "row",
			row: 0,
			source: "session-content",
			partStart: 0,
			payloads: [payload],
		};
		events.push(
			begin,
			statement,
			row,
			{ ...statement, order: 3.3, point: "end" },
			{ ...begin, order: 4, point: "end" },
		);
		finish(events);
		input.backend = "postgres";
		input.partLayoutFile = path.join(input.manifest.runDir, "parts.json");
		await Bun.write(
			input.partLayoutFile,
			JSON.stringify({
				version: 1,
				parts: lines.map(line => ({
					path: "session",
					start: line.start,
					bytes: line.bytes,
					digest: line.digest,
					source: line.start === 0 ? "session-content" : "part",
				})),
			}),
		);
		expect((await accountReplay(input)).failures).toEqual([]);
		statement.bounds = { offset: Number.MAX_SAFE_INTEGER };
		expect((await accountReplay(input)).failures.map(failure => failure.code)).toContain(
			"database-projection-bounds-missing",
		);
		statement.bounds = { offset: Number.MAX_SAFE_INTEGER, end: Number.MAX_SAFE_INTEGER, take: 0 };
		payload.range = { start: Number.MAX_SAFE_INTEGER, bytes: 0 };
		expect((await accountReplay(input)).failures.map(failure => failure.code)).toContain(
			"database-projection-mismatch",
		);
	});
});

it("keeps independent SQL reservation ordinals separate inside one storage call", async () => {
	await fixture(async (input, bytes, lines) => {
		const events = input.events as ReplayEvent[];
		read(events, bytes, { start: lines[2]!.start, bytes: input.stop.cut.start - lines[2]!.start });
		finish(events);
		await database(input, bytes, lines);
		const first = events.filter((event): event is DatabaseEvent => event.kind === "database");
		const secondRow = first.find(event => event.point === "row" && event.row === 1)!;
		events.splice(events.indexOf(secondRow), 1);
		const statement = first.find(event => event.point === "statement")!;
		const ended = first.find(event => event.point === "end")!;
		ended.order = 3.3;
		events.push(
			{ ...statement, order: 3.4, connection: 2, backendPid: 20, reservation: 2, execution: 1 },
			{ ...secondRow, order: 3.5, row: 0, connection: 2, backendPid: 20, reservation: 2, execution: 1 },
			{ ...ended, order: 3.6, connection: 2, backendPid: 20, reservation: 2, execution: 1 },
		);
		events.sort((left, right) => left.order - right.order);
		expect((await accountReplay(input)).failures).toEqual([]);
		const duplicateStatement = { ...statement, order: 3.7, execution: 2 };
		events.push(duplicateStatement, { ...duplicateStatement, order: 3.8, point: "end" });
		events.sort((left, right) => left.order - right.order);
		expect((await accountReplay(input)).failures.map(failure => failure.code)).toContain(
			"database-execution-join-ambiguous",
		);
	});
});

it("permits a listed foreign lookup head only with independent confined snapshot bytes and part geometry", async () => {
	await fixture(async (input, bytes, lines, root) => {
		const events = input.events as ReplayEvent[];
		const operation = events[0]!;
		if (operation.kind !== "operation") throw new Error("fixture operation");
		operation.reducer = undefined;
		operation.queryFile = undefined;
		await Bun.write(operation.snapshotFile!, JSON.stringify({ state: {}, purpose: "lookup-header" }));
		const foreign = new TextEncoder().encode(`${JSON.stringify({ type: "session", id: "x", version: 3 })}\n`);
		const foreignFile = path.join(root, "foreign-header.jsonl");
		await Bun.write(foreignFile, foreign);
		input.headerSnapshots = [{ path: "foreign", file: foreignFile, bytes: foreign.length, sha256: digest(foreign) }];
		const range = { start: 0, bytes: Math.max(lines[0]!.bytes, foreign.length) };
		read(events, bytes, range);
		const begin = events.find((event): event is StorageEvent => event.kind === "storage" && event.point === "begin")!;
		begin.method = "readStoredHeads";
		begin.path = "multiple-paths";
		begin.paths = ["session", "foreign"];
		const ownYield = events.find(
			(event): event is StorageEvent => event.kind === "storage" && event.point === "yield",
		)!;
		ownYield.method = "readStoredHeads";
		ownYield.returned = { start: 0, bytes: lines[0]!.bytes };
		ownYield.digest = lines[0]!.digest;
		events.push({
			...ownYield,
			order: ownYield.order + 0.1,
			path: "foreign",
			returned: { start: 0, bytes: foreign.length },
			digest: digest(foreign),
		});
		finish(events);
		await database(input, bytes, lines);
		for (const event of events)
			if (event.kind === "database") {
				event.queryKind = "readHeads";
				event.bounds = { prefix: range.bytes };
				for (const payload of event.payloads ?? []) payload.column = "head";
			}
		const ownRows = events.filter(
			(event): event is DatabaseEvent => event.kind === "database" && event.point === "row",
		);
		const foreignPart = {
			path: "foreign",
			start: 0,
			bytes: foreign.length,
			digest: digest(foreign),
			source: "session-content" as const,
		};
		const layout = {
			version: 1,
			parts: [
				...lines.map(line => ({
					path: "session",
					start: line.start,
					bytes: line.bytes,
					digest: line.digest,
					source: line.start === 0 ? "session-content" : "part",
				})),
				foreignPart,
			],
		};
		await Bun.write(input.partLayoutFile!, JSON.stringify(layout));
		events.push({
			...ownRows[0]!,
			order: 3.7,
			row: ownRows.length,
			path: "foreign",
			source: "session-content",
			partStart: 0,
			partStoredBytes: foreign.length,
			payloads: [
				{
					column: "head",
					range: { start: 0, bytes: foreign.length },
					digest: digest(foreign),
					wireBytes: foreign.length,
				},
			],
		});
		events.sort((left, right) => left.order - right.order);
		const baseline = await accountReplay(input);
		expect(baseline.failures).toEqual([]);
		expect(baseline.databaseSessionFetches).toBe(2);
		const ownHash = input.headerSnapshots[0]!.sha256;
		input.headerSnapshots[0]!.sha256 = digest("wrong");
		expect((await accountReplay(input)).failures.map(failure => failure.code)).toContain("header-snapshot-invalid");
		input.headerSnapshots[0]!.sha256 = ownHash;
		begin.paths = ["session"];
		expect((await accountReplay(input)).failures.map(failure => failure.code)).toContain("database-path-mismatch");
	});
});

it("rejects a foreign path on an ordinary single-path read even when its header snapshot is known", async () => {
	await fixture(async (input, bytes, lines, root) => {
		const events = input.events as ReplayEvent[];
		const file = path.join(root, "foreign.jsonl");
		await Bun.write(file, bytes);
		input.headerSnapshots = [{ path: "foreign", file, bytes: bytes.length, sha256: digest(bytes) }];
		read(events, bytes, { start: lines[2]!.start, bytes: input.stop.cut.start - lines[2]!.start });
		for (const event of events) if (event.kind === "storage") event.path = "foreign";
		finish(events);
		const control = await accountReplay(input);
		expect(control.failures.map(failure => failure.code)).toContain("storage-path-mismatch");
		expect(control.reads[0]!.allowed).toBe(false);
	});
});

describe("title slot rewritten in place", () => {
	it("digests a head read after the rewrite against the rewritten slot, and fails the same read without the rewrite", async () => {
		await fixture(
			async (input, bytes, _lines, root) => {
				const events = input.events as ReplayEvent[];
				const slot = await rewriteTitle(events, root, "renamed");
				headRead(events, Buffer.concat([slot, bytes.subarray(slot.length)]), input.stop);
				finish(events);
				expect((await accountReplay(input)).failures).toEqual([]);
				input.events = events.filter(event => event.kind !== "write" || event.point !== "title-slot");
				expect((await accountReplay(input)).failures.map(failure => failure.code)).toEqual([
					"yielded-digest-mismatch",
				]);
			},
			[],
			{ title: "original" },
		);
	});

	it("digests a head read before the rewrite against the original slot", async () => {
		await fixture(
			async (input, bytes, _lines, root) => {
				const events = input.events as ReplayEvent[];
				headRead(events, bytes, input.stop);
				const slot = await rewriteTitle(events, root, "renamed");
				finish(events);
				expect((await accountReplay(input)).failures).toEqual([]);
				const yielded = events.find(
					(event): event is StorageEvent => event.kind === "storage" && event.point === "yield",
				)!;
				yielded.digest = digest(Buffer.concat([slot, bytes.subarray(slot.length, input.stop.cut.start)]));
				expect((await accountReplay(input)).failures.map(failure => failure.code)).toEqual([
					"yielded-digest-mismatch",
				]);
			},
			[],
			{ title: "original" },
		);
	});

	it("fails a head read that a rewrite landed during, and one after a rewrite whose bytes it cannot verify", async () => {
		await fixture(
			async (input, bytes, _lines, root) => {
				const opened = [...input.events];
				const during = [...opened];
				headRead(during, bytes, input.stop);
				finish(during);
				await rewriteTitle(during, root, "renamed", storageBegin(during, 1).order + 0.5);
				expect((await accountReplay({ ...input, events: during })).failures.map(failure => failure.code)).toEqual([
					"yielded-title-slot-unplaced",
				]);
				const unverified = [...opened];
				const slot = await rewriteTitle(unverified, root, "renamed");
				await Bun.write(
					path.join(root, "title-slot-renamed.jsonl"),
					serializeTitleSlot({ title: "other", updatedAt: "2026-12-20T00:01:00.000Z" }),
				);
				headRead(unverified, Buffer.concat([slot, bytes.subarray(slot.length)]), input.stop);
				finish(unverified);
				expect(
					(await accountReplay({ ...input, events: unverified })).failures.map(failure => failure.code),
				).toEqual(["committed-write-invalid", "yielded-title-slot-unplaced"]);
			},
			[],
			{ title: "original" },
		);
	});

	it("expects the first-stored slot from a stored-view head read on SQL, and the rewritten slot without a view", async () => {
		await fixture(
			async (input, bytes, _lines, root) => {
				const opened = [...input.events];
				const slot = await rewriteTitle(opened, root, "renamed");
				const renamed = Buffer.concat([slot, bytes.subarray(slot.length)]);
				const failuresOf = async (view: "stored" | undefined, yielded: Uint8Array): Promise<string[]> => {
					const events = [...opened];
					headRead(events, yielded, input.stop);
					for (const event of events) if (event.kind === "storage" && event.readId === 1) event.view = view;
					finish(events);
					input.events = events;
					await storedParts(input, bytes);
					return (await accountReplay(input)).failures.map(failure => failure.code);
				};
				expect(await failuresOf("stored", bytes)).toEqual([]);
				expect(await failuresOf(undefined, renamed)).toEqual([]);
				expect(await failuresOf("stored", renamed)).toEqual(["yielded-digest-mismatch"]);
				expect(await failuresOf(undefined, bytes)).toEqual(["yielded-digest-mismatch"]);
			},
			[],
			{ title: "original" },
		);
	});
});

describe("independent captured dropped-key evidence", () => {
	it("checks kept recall texts before dropped-filter hits and hidden-event order", () => {
		const filter = Buffer.alloc(512, 255).toString("base64");
		expect(
			droppedKeyEvidence("core.memory-recall", { texts: {}, scopes: {}, seen: filter }, { texts: ["old"] }),
		).toBe("filter");
		expect(
			droppedKeyEvidence(
				"core.memory-recall",
				{ texts: { old: "s" }, scopes: {}, seen: filter },
				{ texts: ["old"] },
			),
		).toBeNull();
		expect(
			droppedKeyEvidence("core.memory-recall", { texts: {}, scopes: {}, unknown: 5, unresolved: { at: 6 } }, {}),
		).toBeNull();
		expect(
			droppedKeyEvidence("core.memory-recall", { texts: {}, scopes: {}, unknown: 7, unresolved: { at: 6 } }, {}),
		).toBe("dropped");
	});

	it("requires a live dropped slice that holds the event's key and gives kept card rows precedence", () => {
		const key = cardEventKey("old");
		const hashed = new Bun.CryptoHasher("sha256").update(key).digest();
		const bytes = Buffer.alloc(2048);
		for (let hash = 0; hash < 7; hash++) {
			const bit = hashed.readUInt32BE(hash * 4) % (bytes.length * 8);
			bytes[bit >>> 3]! |= 1 << (bit & 7);
		}
		const filter = bytes.toString("base64");
		const state = { rows: [] as unknown, clock: 300_000_000, slices: [[300_000_000, 1, filter]] };
		const evidence = (change: Partial<typeof state> = {}, event = "old") =>
			droppedKeyEvidence("pi-envoy.card-times", { ...state, ...change }, [event]);
		expect(evidence()).toBe("slice");
		expect(evidence({}, "never dropped")).toBeNull();
		expect(evidence({ slices: [[1, 1, filter]] })).toBeNull();
		// The event's row, as a fold holds it and as a record stores it, whole and then begun again after a slice held it.
		const row = (returned: boolean) => [[key, "ledger", 1, null, false, returned, null]];
		const columns = (marks: string) => ({
			keys: Buffer.from(key, "base64url").toString("base64"),
			marks,
			at: [1],
			clockOffset: [null],
			touched: [null],
		});
		for (const rows of [row(false), columns("4")]) expect(evidence({ rows })).toBeNull();
		for (const rows of [row(true), columns("5")]) expect(evidence({ rows })).toBe("dropped");
	});

	it("decides a dropped key from the stop's record state folded over the tail, never from the state the product captured", async () => {
		const seen = Buffer.alloc(512, 255).toString("base64");
		const recall = (texts: Record<string, string>) => ({ at: 0, scopes: {}, texts, seen });
		const keptRow = [cardEventKey("old"), "ledger", 1, null, false, false, null];
		const cards = (rows: unknown[]) => ({
			rows,
			clock: 300_000_000,
			slices: [[300_000_000, 1, Buffer.alloc(2048, 255).toString("base64")]],
		});
		const cardTimes: AnySessionReducer = {
			id: "pi-envoy.card-times",
			version: 1,
			scope: "file",
			retains: "the replay test's card rows",
			init: () => cards([]),
			step: () => {},
			read: () => undefined,
			validate: (_state: unknown): _state is unknown => true,
		};
		const plugins = new Map([[cardTimes.id, cardTimes]]);
		/** A Hindsight history load that `reducer`'s throw starts, its record's state holding the key where `kept`. */
		const load = async (reducer: string, kept: boolean, reducers?: ReadonlyMap<string, AnySessionReducer>) => {
			const states = {
				"core.memory-recall": encodeReducerState(recall(kept ? { old: "scope" } : {})),
				"pi-envoy.card-times": encodeReducerState(cards(kept ? [keptRow] : [])),
			};
			let accounted: ReplayAccounting | undefined;
			await fixture(
				async (input, bytes, _lines, root) => {
					const events = input.events as ReplayEvent[];
					const query = path.join(root, "reader-query.json");
					const captured = path.join(root, "reader-state.json");
					const recallReader = reducer === "core.memory-recall";
					await Bun.write(query, JSON.stringify(recallReader ? { scope: "scope", texts: ["old"] } : ["old"]));
					// The state the product captured answers the opposite of the record's fold.
					await Bun.write(
						captured,
						JSON.stringify({
							state: recallReader ? recall(kept ? {} : { old: "scope" }) : cards(kept ? [] : [keptRow]),
							purpose: "hindsight",
						}),
					);
					events.push(
						{
							...base,
							order: 3,
							operation: 2,
							parentOperation: 1,
							kind: "operation",
							point: "begin",
							name: "SessionManager.readReducer",
							reducer,
							queryFile: query,
							snapshotFile: captured,
						},
						{
							...base,
							order: 4,
							operation: 2,
							kind: "throw",
							errorId: 3,
							caller: "reader",
							reason: digest("bound"),
						},
						{
							...base,
							order: 5,
							operation: 3,
							parentOperation: 1,
							kind: "operation",
							point: "begin",
							name: "SessionManager.loadHistory",
							causeErrorId: 3,
						},
						{
							...base,
							order: 6,
							operation: 3,
							kind: "load",
							point: "begin",
							loadId: 1,
							reason: null,
							causeErrorId: 3,
						},
					);
					read(events, bytes, { start: 0, bytes: input.stop.cut.start }, 1, 3);
					events.push({
						...base,
						order: events.at(-1)!.order + 1,
						operation: 3,
						kind: "load",
						point: "end",
						loadId: 1,
						reason: null,
					});
					finish(events);
					input.reducers = reducers;
					accounted = await accountReplay(input);
				},
				[],
				{ compaction: { parentId: "cut", resume: { cutEntryId: "cut", reducers: { digest: "", states } } } },
			);
			return {
				codes: accounted!.failures.map(failure => failure.code),
				causes: accounted!.reads.map(read => read.cause),
			};
		};
		expect(await load("core.memory-recall", false)).toEqual({
			codes: [],
			causes: ["dropped-key:filter", "dropped-key:filter"],
		});
		expect((await load("core.memory-recall", true)).codes).toContain("hindsight-unexpected-history-load");
		expect(await load("pi-envoy.card-times", false, plugins)).toEqual({
			codes: [],
			causes: ["dropped-key:slice", "dropped-key:slice"],
		});
		expect((await load("pi-envoy.card-times", true, plugins)).codes).toContain("hindsight-unexpected-history-load");
		expect((await load("pi-envoy.card-times", false)).codes).toEqual([
			"dropped-state-unfolded",
			"hindsight-unexpected-history-load",
		]);
	});

	it("gives a read inside a fence's history load that load's cause, and a read after the load ends its own", async () => {
		await fixture(async (input, bytes) => {
			const opened = [...input.events];
			const fence = (events: ReplayEvent[], readInside: boolean): void => {
				const next = () => events.at(-1)!.order + 1;
				const stall = { ...base, operation: 2, kind: "operation" as const, name: "SessionManager.readReducer" };
				events.push({ ...stall, order: next(), point: "begin", reducer: "pi-legion.phase-stall" });
				events.push({
					...base,
					order: next(),
					operation: 2,
					kind: "throw",
					reducer: "pi-legion.phase-stall",
					errorId: 9,
					caller: "reader",
					reason: digest("fence"),
				});
				events.push({ ...stall, order: next(), point: "error" });
				const history = { ...base, operation: 3, kind: "operation" as const, name: "SessionManager.loadHistory" };
				events.push({ ...history, order: next(), point: "begin", causeErrorId: 9 });
				const load = {
					...base,
					operation: 3,
					kind: "load" as const,
					loadId: 1,
					reason: digest("load"),
					causeErrorId: 9,
				};
				events.push({ ...load, order: next(), point: "begin" });
				const stored = () => {
					read(events, bytes, { start: 0, bytes: input.stop.cut.start }, 1, 3);
					storageBegin(events, 1).causeErrorId = 9;
				};
				if (readInside) stored();
				events.push({ ...load, order: next(), point: "end" });
				if (!readInside) stored();
				events.push({ ...history, order: next(), point: "end" });
				finish(events);
			};
			const causes = async (readInside: boolean) => {
				const events = [...opened];
				fence(events, readInside);
				input.events = events;
				const result = await accountReplay(input);
				expect(result.failures).toEqual([]);
				return result.reads.map(read => [read.readId > 0 ? "read" : "load", read.cause, read.whole, read.allowed]);
			};
			expect(await causes(true)).toEqual([
				["load", "history-load", true, true],
				["read", "history-load", true, true],
			]);
			expect(await causes(false)).toEqual([
				["load", "history-load", true, true],
				["read", "other-pre-cut", true, true],
			]);
		});
	});

	it("counts all four whole-read surfaces and ignores the full-reference way", async () => {
		await fixture(async (input, bytes, _lines, root) => {
			const events = input.events as ReplayEvent[];
			const other = path.join(root, "other-state.json");
			await Bun.write(other, JSON.stringify({ state: null, purpose: "other" }));
			events.push({ ...base, order: 3, kind: "open", path: "full", recordId: null, cutId: null, cause: "hook" });
			events.push({ ...base, order: 4, kind: "load", point: "begin", loadId: 1, reason: null });
			// A read inside the load is the load's; this one, after it and outside Hindsight, is the fourth surface.
			events.push({ ...base, order: 5, kind: "load", point: "end", loadId: 1, reason: null });
			events.push({
				...base,
				order: 6,
				operation: 2,
				kind: "operation",
				point: "begin",
				name: "SessionManager.loadEntries",
				snapshotFile: other,
			});
			read(events, bytes, { start: 0, bytes: input.stop.cut.start }, 1, 2);
			finish(events);
			const result = await accountReplay(input);
			expect(result.reads.map(read => [read.cause, read.whole])).toEqual([
				["full-open:hook", true],
				["history-load", true],
				["other-pre-cut", true],
			]);
			expect(result.wholeSessionRead).toBe(true);
			for (const event of events) event.way = "full";
			expect(await accountReplay(input)).toEqual({
				stop: 1,
				failures: [],
				reads: [],
				wholeSessionRead: false,
				yieldedBytes: 0,
				databasePayloadBytes: 0,
				databasePartFetches: 0,
				databaseSessionFetches: 0,
				databaseMetadataRows: 0,
				boundaryBytes: 0,
				blobFetches: [],
			});
		});
	});
});
