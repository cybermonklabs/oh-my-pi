import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import { BLOB_PREFIX, BlobStore, type SessionBlobTier } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import * as coldEntries from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import * as coldEntryPolicy from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { ColdEntryStore } from "@oh-my-pi/pi-coding-agent/session/cold-entry-store";
import { coldToolCallsMark } from "@oh-my-pi/pi-coding-agent/session/cold-message";
import { ENTRY_PATCH_CUSTOM_TYPE, type EntryPatch } from "@oh-my-pi/pi-coding-agent/session/entry-patches";
import {
	CURRENT_SESSION_VERSION,
	type CompactionEntry,
	type SessionEntry,
	type SessionHeader,
	type SessionMessageEntry,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { visitEntriesFromFileStream } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionEntryIndex, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	TOOL_RESULT_PRUNE_CUSTOM_TYPE,
	type ToolResultPruneRecord,
} from "@oh-my-pi/pi-coding-agent/session/tool-result-prunes";
import { getAgentDir, getBlobsDir, logger, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

const KIB = 1024;
const MIB = 1024 * KIB;
const BODY_BYTES = 64 * KIB;
const TARGETS = 600;
const REPLAY_BYTES = 2 * BODY_BYTES + 4 * KIB;
const TEST_TIMEOUT = 30_000;
const TIMESTAMP = "2026-01-01T00:00:00.000Z";

function body(label: string, bytes = BODY_BYTES): string {
	return label.padEnd(bytes, "x");
}

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 1 };
}

function assistant(text: string, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-20250514",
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
		...overrides,
	};
}

function toolResult(id: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: `call-${id}`,
		toolName: "read",
		content: [{ type: "text", text: body(id) }],
		isError: false,
		timestamp: 3,
	};
}

function message(id: string, value: SessionMessageEntry["message"]): SessionMessageEntry {
	return { type: "message", id, parentId: null, timestamp: TIMESTAMP, message: value };
}

function turns(
	count: number,
	prefix: string,
	make: (id: string) => SessionMessageEntry["message"],
): SessionMessageEntry[] {
	return Array.from({ length: count }, (_, index) => {
		const id = `${prefix}${index}`;
		return message(id, make(id));
	});
}

function custom(id: string, customType: string, data: unknown): SessionEntry {
	return { type: "custom", id, parentId: null, timestamp: TIMESTAMP, customType, data };
}

function patchRecord(id: string, patches: readonly EntryPatch[]): SessionEntry {
	return custom(id, ENTRY_PATCH_CUSTOM_TYPE, { patches });
}

function patchRecords(ids: readonly string[], make: (id: string) => EntryPatch): SessionEntry[] {
	const records: SessionEntry[] = [];
	for (let index = 0; index < ids.length; index += 10) {
		records.push(patchRecord(`patch-${index}`, ids.slice(index, index + 10).map(make)));
	}
	return records;
}

function compaction(id: string, firstKeptEntryId: string, preserveData?: Record<string, unknown>): CompactionEntry {
	return {
		type: "compaction",
		id,
		parentId: null,
		timestamp: TIMESTAMP,
		summary: `Summary ${id}`,
		firstKeptEntryId,
		tokensBefore: 1000,
		preserveData,
	};
}

function cutAndTail(kept = "keep"): SessionEntry[] {
	return [
		...(kept === "keep" ? [message(kept, user("kept"))] : []),
		compaction("cut", kept),
		message("tail", user("tail")),
	];
}

/** Write one chain of entries in transcript order, starting at `parentId` for an append. */
function* records(entries: readonly SessionEntry[], parentId: string | null = null): Generator<string> {
	for (const entry of entries) {
		yield `${JSON.stringify({ ...entry, parentId })}\n`;
		parentId = entry.id;
	}
}

let dir: TempDir;
const managers: SessionManager[] = [];

beforeEach(() => {
	dir = TempDir.createSync("cold-replay-");
});

afterEach(async () => {
	try {
		await Promise.all(managers.splice(0).map(manager => manager.close()));
	} finally {
		await dir.remove();
	}
});

async function writeSession(entries: readonly SessionEntry[], name = "session"): Promise<string> {
	const file = dir.join(`${name}.jsonl`);
	const header: SessionHeader = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: `${path.basename(dir.path())}-${name}`,
		timestamp: TIMESTAMP,
		cwd: dir.path(),
	};
	const sink = Bun.file(file).writer();
	try {
		sink.write(`${JSON.stringify(header)}\n`);
		for (const line of records(entries)) sink.write(line);
	} finally {
		await sink.end();
	}
	expect(Bun.file(file).size).toBeGreaterThan(8 * MIB);
	return file;
}

async function open(file: string, coldStore = true, storage = new FileSessionStorage()): Promise<SessionManager> {
	const manager = await SessionManager.open(file, undefined, storage, { coldStore, suppressBreadcrumb: true });
	managers.push(manager);
	return manager;
}

function entryOf(manager: SessionManager, id: string): SessionEntry {
	const entry = manager.getEntry(id);
	if (!entry) throw new Error(`Missing entry ${id}`);
	return entry;
}

function messageOf(manager: SessionManager, id: string): SessionMessageEntry["message"] {
	const entry = entryOf(manager, id);
	if (entry.type !== "message") throw new Error(`${id} is not a message`);
	return entry.message;
}

function contentOf(manager: SessionManager, id: string): unknown {
	const value = messageOf(manager, id);
	if (!("content" in value)) throw new Error(`${id} has no content`);
	return value.content;
}

/** Sample only whole targets, from the final boundary until the open returns. */
async function sampleReplay(file: string, ids: readonly string[]) {
	const wanted = new Set(ids);
	let targets: SessionEntry[] | undefined;
	let initialWhole = 0;
	let peakBytes = 0;
	let peakWholeAtHydration = 0;
	let peakGrown = 0;
	const hydrations = new Map<string, number>();
	const conversions = new Map<string, number>();
	const objectSizes = new WeakMap<object, number>();

	function bodyBytes(entry: SessionEntry): number {
		const value =
			entry.type === "message" && "content" in entry.message
				? entry.message.content
				: entry.type === "compaction"
					? entry.preserveData
					: undefined;
		// The fixture's string bodies are plain ASCII without JSON escapes.
		if (typeof value === "string") return value.length + 2;
		if (typeof value !== "object" || value === null) return 0;
		const known = objectSizes.get(value);
		if (known !== undefined) return known;
		const size = Buffer.byteLength(JSON.stringify(value));
		objectSizes.set(value, size);
		return size;
	}

	function sample(atHydration = false): void {
		if (!targets) return;
		let bytes = 0;
		let whole = 0;
		let grown = 0;
		for (const entry of targets) {
			if (coldEntries.isColdEntry(entry)) continue;
			whole++;
			const size = bodyBytes(entry);
			bytes += size;
			if (size > BODY_BYTES) grown++;
		}
		peakBytes = Math.max(bytes, peakBytes);
		peakGrown = Math.max(grown, peakGrown);
		if (atHydration) peakWholeAtHydration = Math.max(whole, peakWholeAtHydration);
	}

	const { coldBoundary } = coldEntryPolicy;
	const get = SessionEntryIndex.prototype.get;
	const { noteHydration } = ColdEntryStore.prototype;
	const { convertToColdEntry } = coldEntries;
	const boundary = vi.spyOn(coldEntryPolicy, "coldBoundary").mockImplementation((...args) => {
		const result = coldBoundary(...args);
		targets = args[0].filter(entry => wanted.has(entry.id));
		initialWhole = targets.filter(entry => !coldEntries.isColdEntry(entry)).length;
		sample();
		return result;
	});
	const lookup = vi.spyOn(SessionEntryIndex.prototype, "get").mockImplementation(function (
		this: SessionEntryIndex,
		id,
	) {
		if (wanted.has(id)) sample();
		return get.call(this, id);
	});
	const hydrate = vi.spyOn(ColdEntryStore.prototype, "noteHydration").mockImplementation(function (
		this: ColdEntryStore,
		entry,
	) {
		const { id } = entry as SessionEntry;
		if (targets && wanted.has(id)) {
			hydrations.set(id, (hydrations.get(id) ?? 0) + 1);
			sample(true);
		}
		noteHydration.call(this, entry);
	});
	const convert = vi.spyOn(coldEntries, "convertToColdEntry").mockImplementation((...args) => {
		const [entry] = args;
		const replayTarget = targets !== undefined && wanted.has(entry.id);
		if (replayTarget) sample();
		const converted = convertToColdEntry(...args);
		if (replayTarget && converted) conversions.set(entry.id, (conversions.get(entry.id) ?? 0) + 1);
		return converted;
	});
	try {
		const manager = await open(file);
		expect(targets?.map(entry => entry.id)).toEqual([...ids]);
		return { manager, initialWhole, peakBytes, peakGrown, peakWholeAtHydration, hydrations, conversions };
	} finally {
		convert.mockRestore();
		hydrate.mockRestore();
		lookup.mockRestore();
		boundary.mockRestore();
	}
}

function markedContent(id: string, edited: boolean): AssistantMessage["content"] {
	const result: AssistantMessage["content"] = [
		{ type: "text", text: body(`${id} ${edited ? "edited" : "original"}`) },
		{ type: "toolCall", id: `${id}-${edited ? "one" : "old"}`, name: "read", arguments: { line: 1 } },
	];
	if (edited) result.push({ type: "toolCall", id: `${id}-two`, name: "read", arguments: { line: 2 } });
	return result;
}

async function backingBytes(memory: boolean): Promise<void> {
	const large = () => ({ text: randomBytes((3 * MIB) / 2).toString("base64") });
	const prefix = [
		...turns(80, "pad-", id => user(body(id))),
		message("old-kept", user("old kept")),
		compaction("x", "old-kept", large()),
		compaction("y", "old-kept", large()),
	];
	const edits = [1, 2, 3, 4, 5].flatMap(revision => [
		patchRecord(`x-${revision}`, [{ entryId: "x", entry: { tokensAfter: revision * 100 } }]),
		patchRecord(`y-${revision}`, [{ entryId: "y", entry: { warning: `warning ${revision}` } }]),
	]);
	const tail = cutAndTail();
	const base = await writeSession([...prefix, ...edits.slice(-2), ...tail], "baseline");
	const file = await writeSession([...prefix, ...edits, ...tail], "interleaved");
	let tmp = dir.path();
	if (memory) {
		await Bun.write(dir.join("regular-file"), "");
		tmp = dir.join("regular-file", "tmp");
	}
	const tmpdir = vi.spyOn(os, "tmpdir").mockReturnValue(tmp);
	try {
		const baseline = await open(base);
		const { manager, hydrations } = await sampleReplay(file, ["x", "y"]);
		const compact = baseline.coldStoreStats();
		const interleaved = manager.coldStoreStats();
		expect(compact.storeInMemory).toBe(memory);
		expect(interleaved.storeInMemory).toBe(memory);
		const metric = memory ? "compressedBytes" : "storeBytes";
		expect(compact[metric]).toBeGreaterThan(2 * MIB);
		expect(interleaved[metric] - compact[metric]).toBeLessThanOrEqual(64 * KIB);
		expect([hydrations.get("x"), hydrations.get("y")]).toEqual([1, 1]);
		const whole = await open(file, false);
		for (const id of ["x", "y"]) {
			const entry = entryOf(manager, id);
			expect(coldEntries.isColdEntry(entry)).toBe(true);
			expect(coldEntries.coldEntryForPersistence(entry)).toEqual(entryOf(whole, id));
		}
		expect(entryOf(manager, "x")).toHaveProperty("tokensAfter", 500);
		expect(entryOf(manager, "y")).toHaveProperty("warning", "warning 5");
	} finally {
		tmpdir.mockRestore();
	}
}

describe("load-time replay of cold entries", () => {
	it(
		"bounds whole assistant patches and refreshes tool-call marks",
		async () => {
			const older = turns(TARGETS, "a", id => assistant("", { content: markedContent(id, false) }));
			const ids = older.map(entry => entry.id);
			const patches = patchRecords(ids, id => ({ entryId: id, message: { content: markedContent(id, true) } }));
			const first = ids[0]!;
			patches.push(
				patchRecord("last-patch", [{ entryId: first, message: { content: markedContent("last", true) } }]),
			);
			const file = await writeSession([...older, ...patches, ...cutAndTail()]);

			const { manager, initialWhole, peakBytes, hydrations } = await sampleReplay(file, ids);
			expect(initialWhole).toBe(0);
			expect(peakBytes).toBeGreaterThanOrEqual(BODY_BYTES);
			expect(peakBytes).toBeLessThanOrEqual(REPLAY_BYTES);
			expect(hydrations.size).toBe(ids.length);
			expect(hydrations.get(first)).toBe(1);
			const materializations = manager.coldStoreStats().materializations;
			for (const id of ids) {
				const entry = entryOf(manager, id);
				const call = id === first ? "last" : id;
				expect(coldEntries.isColdEntry(entry)).toBe(true);
				expect(coldToolCallsMark(entry)).toEqual([
					null,
					{ type: "toolCall", id: `${call}-one`, name: "read" },
					{ type: "toolCall", id: `${call}-two`, name: "read" },
				]);
			}
			expect(manager.coldStoreStats().materializations).toBe(materializations);
			const whole = await open(file, false);
			for (const id of ids) expect(contentOf(manager, id)).toEqual(contentOf(whole, id));
			expect(contentOf(manager, first)).toEqual(markedContent("last", true));
		},
		TEST_TIMEOUT,
	);

	it(
		"bounds whole bytes when patches enlarge cold user messages",
		async () => {
			const older = turns(TARGETS, "u", id => user(body(id, KIB)));
			const ids = older.map(entry => entry.id);
			const patches = patchRecords(ids, id => ({ entryId: id, message: { content: body(`edited ${id}`) } }));
			const file = await writeSession([...older, ...patches, ...cutAndTail()]);

			const { manager, initialWhole, peakBytes, hydrations } = await sampleReplay(file, ids);
			expect(initialWhole).toBe(0);
			expect(peakBytes).toBeGreaterThanOrEqual(BODY_BYTES);
			expect(peakBytes).toBeLessThanOrEqual(REPLAY_BYTES);
			expect(hydrations.size).toBe(ids.length);
			for (const id of ids) {
				expect(coldEntries.isColdEntry(entryOf(manager, id))).toBe(true);
				expect(contentOf(manager, id)).toBe(body(`edited ${id}`));
			}
		},
		TEST_TIMEOUT,
	);

	it(
		"cools whole user targets made obsolete by an appended compaction",
		async () => {
			const older = turns(TARGETS, "u", id => user(body(id, BODY_BYTES - 2)));
			const ids = older.slice(-10).map(entry => entry.id);
			const prefix = [...older, ...cutAndTail(ids[0]!), message("tail-2", user("second tail"))];
			const file = await writeSession(prefix);
			const newer = turns(300, "new-", id => user(body(id)));
			const append = [
				...newer,
				compaction("new-cut", newer.at(-1)!.id),
				message("new-tail", user("new tail")),
				patchRecord(
					"expand-old-tail",
					ids.map(id => ({ entryId: id, message: { content: body(`expanded ${id}`, MIB) } })),
				),
			];

			let appended = false;
			const { coldRules } = coldEntryPolicy;
			const rules = vi.spyOn(coldEntryPolicy, "coldRules").mockImplementation((...args) => {
				const result = coldRules(...args);
				if (!appended) {
					for (const line of records(append, "tail-2")) fs.appendFileSync(file, line);
					appended = true;
				}
				return result;
			});
			try {
				const { manager, initialWhole, peakBytes, peakGrown } = await sampleReplay(file, ids);
				expect(manager.coldStoreStats()).toMatchObject({
					loadPlan: { abandoned: false, stoppedAt: prefix.length },
				});
				expect(initialWhole).toBe(ids.length);
				expect(peakGrown).toBe(1);
				expect(peakBytes).toBeLessThanOrEqual(MIB + 9 * BODY_BYTES + 4 * KIB);
				for (const id of ids) {
					expect(coldEntries.isColdEntry(entryOf(manager, id))).toBe(true);
					expect(contentOf(manager, id)).toBe(body(`expanded ${id}`, MIB));
				}
			} finally {
				rules.mockRestore();
			}
		},
		TEST_TIMEOUT,
	);

	it(
		"bounds whole pruned results and preserves replay values and warnings",
		async () => {
			const older = turns(TARGETS, "r", toolResult);
			const ids = older.map(entry => entry.id);
			const prune = (entryId: string, prunedAt: number): ToolResultPruneRecord => ({
				entryId,
				// A blanked result retains its notice. Enough of these still exceed the whole-byte bound.
				notice: body(`[${entryId} pruned at ${prunedAt}] `, 512),
				prunedAt,
			});
			const prunes: SessionEntry[] = [];
			for (let index = 0; index < ids.length; index += 10) {
				prunes.push(
					custom(`prune-${index}`, TOOL_RESULT_PRUNE_CUSTOM_TYPE, {
						results: ids.slice(index, index + 10).map(id => prune(id, 7)),
					}),
				);
			}
			const file = await writeSession([
				...older,
				patchRecord("patch-before-prunes", [
					{ entryId: "r0", message: { content: [{ type: "text", text: "patched result" }] } },
				]),
				...prunes,
				custom("prune-again", TOOL_RESULT_PRUNE_CUSTOM_TYPE, { results: [prune("r0", 8), prune("r1", 8)] }),
				custom("bad-prune", TOOL_RESULT_PRUNE_CUSTOM_TYPE, { results: [{ entryId: "r0" }] }),
				custom("missed-prune", TOOL_RESULT_PRUNE_CUSTOM_TYPE, { results: [prune("missing", 8), prune("keep", 8)] }),
				custom("bad-patch", ENTRY_PATCH_CUSTOM_TYPE, {
					patches: [{ entryId: "r0", message: { prunedAt: "bad" } }],
				}),
				patchRecord("missed-patch", [
					{ entryId: "missing", message: { content: [] } },
					{ entryId: "keep", message: { prunedAt: 8 } },
				]),
				...cutAndTail(),
			]);

			const warn = vi.spyOn(logger, "warn");
			try {
				const { manager, initialWhole, peakBytes, hydrations } = await sampleReplay(file, ids);
				expect(initialWhole).toBe(0);
				expect(peakBytes).toBeGreaterThanOrEqual(BODY_BYTES);
				expect(peakBytes).toBeLessThanOrEqual(REPLAY_BYTES);
				expect(hydrations.size).toBe(ids.length);
				const expectedWarnings = [
					["Skipping malformed tool-result prune record", { id: "bad-prune" }],
					["Tool-result prune record targets no tool result", { id: "missed-prune", target: "missing" }],
					["Tool-result prune record targets no tool result", { id: "missed-prune", target: "keep" }],
					["Skipping malformed entry patch record", { id: "bad-patch" }],
					["Entry patch record targets no matching entry", { id: "missed-patch", target: "missing" }],
					["Skipping entry patch that does not fit its target", { id: "missed-patch", target: "keep" }],
				];
				const warnings = warn.mock.calls.filter(([text]) =>
					expectedWarnings.some(([expected]) => text === expected),
				);
				expect(warnings).toHaveLength(expectedWarnings.length);
				expect(warnings).toEqual(expect.arrayContaining(expectedWarnings));
				expect(messageOf(manager, "keep")).toEqual(user("kept"));
				for (const [index, id] of ids.entries()) {
					const prunedAt = index < 2 ? 8 : 7;
					const text = index === 0 ? "patched result" : prune(id, prunedAt).notice;
					const entry = entryOf(manager, id);
					expect(coldEntries.isColdEntry(entry)).toBe(true);
					expect(messageOf(manager, id)).toMatchObject({ prunedAt, content: [{ type: "text", text }] });
				}
			} finally {
				warn.mockRestore();
			}
		},
		TEST_TIMEOUT,
	);

	it.skipIf(process.getuid === undefined)(
		"bounds backing bytes for interleaved patches in the file store",
		() => backingBytes(false),
		TEST_TIMEOUT,
	);
	it("bounds backing bytes for interleaved patches in the memory store", () => backingBytes(true), TEST_TIMEOUT);

	it(
		"sanitizes patched Copilot turns before cooling them once",
		async () => {
			const older = turns(TARGETS, "copilot-", id =>
				assistant(body(id), {
					api: "openai-responses",
					provider: "github-copilot",
					model: "gpt-5",
					providerPayload: { type: "openaiResponsesHistory", items: [{ id: `item-${id}` }] },
				}),
			);
			const ids = older.map(entry => entry.id);
			const patched = ids[0]!;
			const expectedContent: AssistantMessage["content"] = [
				{ type: "thinking", thinking: "patched reasoning" },
				{ type: "text", text: body("patched reply") },
			];
			const entries = [
				...older,
				patchRecord("signed-thinking", [
					{
						entryId: patched,
						message: {
							content: [
								{ type: "thinking", thinking: "patched reasoning", thinkingSignature: "removed signature" },
								{ type: "text", text: body("patched reply") },
							],
						},
					},
				]),
				...cutAndTail(),
			];
			const file = await writeSession(entries);
			const wholeFile = await writeSession(entries, "whole");
			const { manager, initialWhole, peakWholeAtHydration, hydrations, conversions } = await sampleReplay(file, ids);
			expect(initialWhole).toBe(0);
			expect(hydrations.size).toBe(ids.length);
			expect(peakWholeAtHydration).toBe(1);
			expect(manager.bodyRevision).toBe(1);
			expect(conversions.get(patched)).toBe(1);
			const whole = await open(wholeFile, false);
			expect(manager.buildSessionContext()).toEqual(whole.buildSessionContext());
			expect(contentOf(manager, patched)).toEqual(expectedContent);
			// An append to a current journal may leave derived edits pending until the next full write.
			await manager.rewriteEntries();
			await manager.flush();
			const savedFile = manager.getSessionFile();
			if (!savedFile) throw new Error("Expected a persisted journal");
			const replies: { id: string; message: AssistantMessage }[] = [];
			await visitEntriesFromFileStream(
				savedFile,
				entry => {
					if (entry.type === "message" && entry.message.role === "assistant") {
						replies.push({ id: entry.id, message: entry.message });
					}
				},
				{ storage: new FileSessionStorage(), throwIfMissing: true },
			);
			expect(replies.map(entry => entry.id)).toEqual(ids);
			expect(replies[0]?.message.content).toEqual(expectedContent);
			for (const { message: reply } of replies) {
				expect(reply).not.toHaveProperty("providerPayload");
				expect(reply.content.some(block => block.type === "thinking" && "thinkingSignature" in block)).toBe(false);
			}
		},
		TEST_TIMEOUT,
	);

	it(
		"references and restores images before the cold cut",
		async () => {
			const images = [
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jWZkAAAAASUVORK5CYII=",
				"R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
			].map((data, index) => {
				const bytes = Buffer.from(data, "base64");
				const hash = new Bun.SHA256().update(bytes).digest("hex");
				return { id: `image-${index}`, data, bytes, hash, mimeType: index === 0 ? "image/png" : "image/gif" };
			});
			const file = await writeSession([
				...images.map(image =>
					message(image.id, {
						role: "user",
						content: [{ type: "image", data: `${BLOB_PREFIX}${image.hash}`, mimeType: image.mimeType }],
						timestamp: 1,
					}),
				),
				...turns(300, "pad-", id => user(body(id))),
				...cutAndTail(),
			]);
			const previousAgentDir = getAgentDir();
			const previousOverride = process.env.PI_CODING_AGENT_DIR;
			const read = async (coldStore: boolean) => {
				setAgentDir(dir.join(coldStore ? "cold-agent" : "whole-agent"));
				const blobs = new Map<string, Buffer>(images.map(image => [image.hash, image.bytes]));
				const references = new Map<string, string[]>();
				const tier: SessionBlobTier = {
					store: (hash, bytes) => {
						blobs.set(hash, bytes);
					},
					sizes: async hashes =>
						new Map(
							hashes.flatMap(hash => {
								const bytes = blobs.get(hash);
								return bytes === undefined ? [] : [[hash, bytes.length] as const];
							}),
						),
					read: async (hashes, visit) => {
						for (const hash of hashes) {
							const bytes = blobs.get(hash);
							if (bytes) await visit(hash, bytes);
						}
					},
					repair: async () => 0,
					reference: async (sessionPath, hashes) => {
						references.set(sessionPath, [...hashes].sort());
					},
					sweep: async () => ({ candidates: 0, deleted: 0, bytes: 0 }),
				};
				const manager = await open(file, coldStore, Object.assign(new FileSessionStorage(), { blobTier: tier }));
				if (coldStore) expect(manager.coldStoreStats().materializations).toBe(0);
				for (const { id } of images) expect(coldEntries.isColdEntry(entryOf(manager, id))).toBe(coldStore);
				const held = images.map(({ id }) => contentOf(manager, id));
				return { references: references.get(manager.getSessionFile()!), held };
			};
			try {
				const cold = await read(true);
				const whole = await read(false);
				expect(cold).toEqual(whole);
				expect(cold.references).toEqual(images.map(image => image.hash).sort());
				expect(cold.held).toEqual(images.map(({ data, mimeType }) => [{ type: "image", data, mimeType }]));
			} finally {
				setAgentDir(previousAgentDir);
				if (previousOverride === undefined) delete process.env.PI_CODING_AGENT_DIR;
				else process.env.PI_CODING_AGENT_DIR = previousOverride;
			}
		},
		TEST_TIMEOUT,
	);

	it(
		"keeps a shared image externalized when a cold patch updates many old turns",
		async () => {
			const previousAgentDir = getAgentDir();
			const previousOverride = process.env.PI_CODING_AGENT_DIR;
			setAgentDir(dir.join("image-agent"));
			try {
				const imageBytes = randomBytes(256 * KIB);
				const blob = await new BlobStore(getBlobsDir()).put(imageBytes);
				const image = { type: "image", data: blob.ref, mimeType: "image/png" } as const;
				const targets = turns(12, "target-", id => user(id));
				const file = await writeSession([
					...targets,
					...turns(300, "pad-", id => user(body(id))),
					...cutAndTail(),
					patchRecord(
						"image-patch",
						targets.map(({ id }) => ({ entryId: id, message: { content: [image] } })),
					),
				]);
				const manager = await open(file);
				const stats = manager.coldStoreStats();
				expect(stats.loadPlan).not.toBeNull();
				expect(coldEntries.isColdEntry(entryOf(manager, "image-patch"))).toBe(true);
				expect(stats.storeBytes).toBeLessThan(Bun.file(file).size + 64 * KIB);
				for (const { id } of targets) {
					const stored = coldEntries.coldEntryForPersistence(entryOf(manager, id));
					expect(stored).toMatchObject({ type: "message", message: { content: [image] } });
				}
				expect(contentOf(manager, targets[0]!.id)).toEqual([{ ...image, data: imageBytes.toString("base64") }]);
			} finally {
				setAgentDir(previousAgentDir);
				if (previousOverride === undefined) delete process.env.PI_CODING_AGENT_DIR;
				else process.env.PI_CODING_AGENT_DIR = previousOverride;
			}
		},
		TEST_TIMEOUT,
	);

	it(
		"reuses a decoded oversized cold patch across consecutive replay targets",
		async () => {
			const targets = turns(8, "target-", id => user(id));
			const patches = targets.map(({ id }) => ({ entryId: id, message: { content: body(id, (17 * MIB) / 8) } }));
			const patch = patchRecord("oversized-patch", patches);
			expect(Buffer.byteLength(JSON.stringify(patch))).toBeGreaterThan(16 * MIB);
			const file = await writeSession([
				...targets,
				...turns(300, "pad-", id => user(body(id))),
				...cutAndTail(),
				patch,
			]);
			const parse = ColdEntryStore.prototype.parse;
			let sourceParses = 0;
			const spy = vi.spyOn(ColdEntryStore.prototype, "parse").mockImplementation(function (
				this: ColdEntryStore,
				...args: Parameters<typeof parse>
			) {
				const parsed = parse.apply(this, args);
				if (parsed.id === "oversized-patch") sourceParses++;
				return parsed;
			});
			let manager: SessionManager;
			try {
				manager = await open(file);
			} finally {
				spy.mockRestore();
			}
			expect(manager.coldStoreStats().loadPlan).not.toBeNull();
			expect(coldEntries.isColdEntry(entryOf(manager, "oversized-patch"))).toBe(true);
			expect(sourceParses).toBeGreaterThan(0);
			expect(sourceParses).toBeLessThanOrEqual(2);
			for (const { entryId, message } of patches) {
				expect(coldEntries.isColdEntry(entryOf(manager, entryId))).toBe(true);
				expect(contentOf(manager, entryId)).toBe(message.content);
			}
		},
		TEST_TIMEOUT,
	);
});

it("keeps an edit of a replayed cold entry when another writer changes a different entry", async () => {
	const file = await writeSession([
		message("other", user("original other text")),
		message("edited", user("original text")),
		...turns(129, "pad-", id => user(body(id))),
		...cutAndTail(),
		patchRecord("patch", [{ entryId: "edited", message: { content: "replayed text" } }]),
	]);
	const manager = await open(file);
	const edited = entryOf(manager, "edited");
	expect(coldEntries.isColdEntry(edited)).toBe(true);
	manager.branch(edited.id);
	manager.buildSessionContext();
	expect(coldEntries.isColdEntry(edited)).toBe(false);
	expect(coldEntries.isColdEntry(entryOf(manager, "other"))).toBe(false);
	const turn = messageOf(manager, edited.id);
	if (turn.role !== "user") throw new Error("Expected the replayed user turn");
	expect(turn.content).toBe("replayed text");
	Object.assign(turn, { content: "local edit after replay" });

	const other = new FileSessionStorage();
	const stored = await other.readText(file);
	const revised = stored.replace('"content":"original other text"', '"content":"another writer changed this"');
	expect(revised).not.toBe(stored);
	await other.writeText(file, revised);
	await other.drain();

	await manager.rewriteEntries();
	const reopened = await open(file, false);
	expect(contentOf(reopened, edited.id)).toBe("local edit after replay");
	expect(contentOf(reopened, "other")).toBe("another writer changed this");
});
