import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage, ImageContent, TextContent, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { SessionStoreMasker } from "@oh-my-pi/pi-coding-agent/secrets/session-store-mask";
import {
	BLOB_PREFIX,
	BlobStore,
	externalizeImageDataUrlSync,
	type SessionBlobTier,
} from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { convertToColdEntry, isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import { ColdEntryStore, type ColdRecord } from "@oh-my-pi/pi-coding-agent/session/cold-entry-store";
import {
	CURRENT_SESSION_VERSION,
	type SessionEntry,
	type SessionHeader,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { maskSessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entry-mask";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	entryRecordText,
	persistedEntryText,
	prepareEntryForPersistence,
} from "@oh-my-pi/pi-coding-agent/session/session-persistence";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	getBlobsDir,
	getConfigRootDir,
	logger,
	setAgentDir,
	stringifyJsonIteratively,
	TempDir,
} from "@oh-my-pi/pi-utils";
import { coldDirIn, withoutAccountId } from "../helpers/account-id";
import { HAS_PROC_FD } from "../helpers/open-descriptors";
import { DEEP_LEVELS, nestedChain, nestingOf } from "../../../ai/test/helpers/deep-nesting";

/** Larger than any value a cold entry keeps in memory. */
const BODY = "x".repeat(4096);
const COLD_DIR = coldDirIn(os.tmpdir());
const TIMESTAMP = "2026-01-01T00:00:00.000Z";

function usage() {
	return {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function assistant(text: string) {
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
		api: "anthropic-messages" as const,
		provider: "anthropic" as const,
		model: "claude-sonnet-4-20250514",
		usage: usage(),
		stopReason: "stop" as const,
		timestamp: 2,
	};
}

/** A transcript record of a fixture: its id, and whatever else the record holds. */
type FixtureRecord = { readonly id: string } & Record<string, unknown>;

/**
 * Write `records` to `dir/session.jsonl` after a header, each stamped
 * {@link TIMESTAMP} and, unless it names its own parent, the child of the
 * record before it (the first a root). The session id is the directory's
 * name, so no two tests share a session (a manager another test left open
 * keeps its writer claim on its session).
 */
async function writeTranscript(dir: string, records: readonly FixtureRecord[]): Promise<string> {
	const header: SessionHeader = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: path.basename(dir),
		timestamp: TIMESTAMP,
		cwd: dir,
	};
	const entries = records.map(({ id, ...fields }, index) => ({
		type: fields.type,
		id,
		parentId: index === 0 ? null : records[index - 1]!.id,
		timestamp: TIMESTAMP,
		...fields,
	}));
	const file = path.join(dir, "session.jsonl");
	// The writer that keeps its own stack: Bun's JSON.stringify takes seconds on a line as deep as JSON.parse reads.
	await Bun.write(file, [header, ...entries].map(line => `${stringifyJsonIteratively(line)}\n`).join(""));
	return file;
}

/**
 * A session whose compaction keeps `u2` on: `u1` and `a1` lie before the cut,
 * and so does `m1`, a model change, which stays whole by kind.
 */
function writeSession(dir: string): Promise<string> {
	const records: FixtureRecord[] = [
		{ type: "message", id: "u1", message: { role: "user", content: `u1 ${BODY}`, timestamp: 1 } },
		{ type: "model_change", id: "m1", model: "anthropic/claude-sonnet-4-20250514" },
		{ type: "message", id: "a1", message: assistant(`a1 ${BODY}`) },
		{ type: "message", id: "u2", message: { role: "user", content: `u2 ${BODY}`, timestamp: 3 } },
		{ type: "compaction", id: "c1", summary: `c1 ${BODY}`, firstKeptEntryId: "u2", tokensBefore: 1000 },
		{ type: "message", id: "a2", message: assistant(`a2 ${BODY}`) },
	];
	return writeTranscript(dir, records);
}

/** Raw subprocess events a tool kept; a written line leaves them out. */
const JSONL_EVENTS = [{ type: "stdout", text: "event" }];

/**
 * A session whose tool result `r1` has `details` nested {@link DEEP_LEVELS}
 * levels (a tool returns any JSON) around `bottom` (`{ leaf: "bottom" }` when
 * not given). With `compacted`, `r1` lies before the cut of `c1`, which keeps
 * `u2` on; without it the session ends at `u2`, every entry whole. With
 * `jsonlEvents`, `r1`'s message and the bottom of its `details` hold
 * {@link JSONL_EVENTS}, which a written line leaves out.
 */
function writeDeepSession(
	dir: string,
	options: { compacted: boolean; jsonlEvents?: boolean; bottom?: Record<string, unknown> },
): Promise<string> {
	const { compacted, jsonlEvents = false, bottom = { leaf: "bottom" } } = options;
	const events = jsonlEvents ? { jsonlEvents: JSONL_EVENTS } : {};
	const records: FixtureRecord[] = [
		{ type: "message", id: "u1", message: { role: "user", content: `u1 ${BODY}`, timestamp: 1 } },
		{
			type: "message",
			id: "a1",
			message: {
				...assistant(`a1 ${BODY}`),
				content: [{ type: "toolCall", id: "call-1", name: "inspect", arguments: {} }],
				stopReason: "toolUse",
			},
		},
		{
			type: "message",
			id: "r1",
			message: {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "inspect",
				content: [{ type: "text", text: `r1 ${BODY}` }],
				details: nestedChain({ ...bottom, ...events }),
				isError: false,
				timestamp: 2,
				...events,
			},
		},
		{ type: "message", id: "u2", message: { role: "user", content: `u2 ${BODY}`, timestamp: 3 } },
	];
	if (compacted) {
		records.push(
			{ type: "compaction", id: "c1", summary: `c1 ${BODY}`, firstKeptEntryId: "u2", tokensBefore: 1000 },
			{ type: "message", id: "a2", message: assistant(`a2 ${BODY}`) },
		);
	}
	return writeTranscript(dir, records);
}

function open(file: string, coldStore = true): Promise<SessionManager> {
	return SessionManager.open(file, undefined, new FileSessionStorage(), { suppressBreadcrumb: true, coldStore });
}

function entry(manager: SessionManager, id: string): SessionEntry {
	const found = manager.getEntry(id);
	if (!found) throw new Error(`missing entry ${id}`);
	return found;
}

function messageOf(found: SessionEntry) {
	if (found.type !== "message") throw new Error(`entry ${found.id} is not a message`);
	return found.message;
}

/** The message of tool result entry `found`. */
function toolResultOf(found: SessionEntry) {
	const message = messageOf(found);
	if (message.role !== "toolResult") throw new Error(`entry ${found.id} is not a tool result`);
	return message;
}

/** The content of a user or assistant message entry of the fixture. */
function contentOf(found: SessionEntry): string | TextContent[] {
	const message = messageOf(found);
	if (message.role !== "user" && message.role !== "assistant") throw new Error(`entry ${found.id} has no text`);
	return message.content as string | TextContent[];
}

function textOf(found: SessionEntry): string {
	const content = contentOf(found);
	if (typeof content === "string") return content;
	return content.map(block => block.text).join("");
}

/** Descriptors of this process open on a cold store file in `dir`, by fd number. */
function coldStoreDescriptors(dir = COLD_DIR): Map<string, string> {
	const found = new Map<string, string>();
	for (const fd of fs.readdirSync("/proc/self/fd")) {
		let target: string;
		try {
			target = fs.readlinkSync(`/proc/self/fd/${fd}`);
		} catch {
			continue;
		}
		if (target.startsWith(`${dir}${path.sep}`)) found.set(fd, target);
	}
	return found;
}

/** The bytes of the one cold store file in `dir` this process holds open, read through its descriptor. */
function storeFileBytes(dir: string): number {
	const descriptors = [...coldStoreDescriptors(dir).keys()];
	if (descriptors.length !== 1) throw new Error(`${descriptors.length} cold store files open in ${dir}, not one`);
	return fs.fstatSync(Number(descriptors[0])).size;
}

/** Three records appended to `store` in one synchronous pass, and what `kept` reads before that pass ends. */
function appendInOnePass(
	store: ColdEntryStore,
	kept: () => number,
): { records: ColdRecord[]; bytes: number; inPass: number } {
	const data = ["c1", "c2", "c3"].map(id => Buffer.from(JSON.stringify({ type: "custom", id, data: BODY })));
	const records = data.map(record => store.append(record));
	return { records, bytes: data.reduce((sum, record) => sum + record.length, 0), inPass: kept() };
}

/** What `work` returned, or the message of what it threw. */
function outcomeOf(work: () => string): string {
	try {
		return work();
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/** A `fs.writeSync` that fails as a full disk does for the writes whose bytes `refuses` picks, and makes the rest. */
function fillDisk(refuses: (data: Buffer) => boolean): void {
	const realWrite = fs.writeSync;
	vi.spyOn(fs, "writeSync").mockImplementation(((...args: Parameters<typeof fs.writeSync>) => {
		if (Buffer.isBuffer(args[1]) && refuses(args[1])) {
			throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
		}
		return Reflect.apply(realWrite, fs, args);
	}) as typeof fs.writeSync);
}

/**
 * Let the current synchronous pass end, and the passes its microtasks start: one event-loop turn, by which every
 * microtask queued so far has run, and each one those queued. No clock is involved: the sleep is of no length.
 */
function endOfPasses(): Promise<void> {
	return Bun.sleep(0);
}

/**
 * Run full collections until `done` holds, at most `rounds` times. Finalizers
 * run as tasks after a collection, so each round yields one event-loop turn;
 * no clock is involved.
 */
async function collectGarbage(done: () => boolean, rounds = 20): Promise<void> {
	for (let round = 0; round < rounds && !done(); round++) {
		Bun.gc(true);
		await Bun.sleep(0);
	}
}

/**
 * Run full collections until `done` holds, with a timer turn between them, for at most `ms` of real time. Bun can keep
 * an object nothing refers to alive for about a second after a process has opened a few sessions, however many
 * zero-length turns {@link collectGarbage} yields, so a wait for such an object's finalizer is bounded by time.
 */
async function collectGarbageWithin(done: () => boolean, ms: number): Promise<void> {
	const deadline = performance.now() + ms;
	while (!done() && performance.now() < deadline) {
		Bun.gc(true);
		await Bun.sleep(10);
	}
}

/** Text longer than a persisted line keeps: a full write cuts it. */
const UNCUT_TEXT = "y".repeat(600_000);
const TRUNCATION_NOTICE = "[Session persistence truncated large content]";

interface StoredImage {
	bytes: Buffer;
	hash: string;
	ref: string;
}

/** Two images, larger than a persisted line keeps inline, in the current agent's blob store. */
function storeImages(): [StoredImage, StoredImage] {
	const blobs = new BlobStore(getBlobsDir());
	const store = (fill: number): StoredImage => {
		const bytes = Buffer.alloc(3000, fill);
		const { hash, ref } = blobs.putSync(bytes, { extension: "png" });
		return { bytes, hash, ref };
	};
	return [store(1), store(2)];
}

/** An image a signed block carries: a persisted line keeps the block, and so the image, verbatim. */
const SIGNED_IMAGE = Buffer.alloc(3000, 3).toString("base64");

/**
 * A session whose compaction `c1` keeps `u2` on, so `u1` and `a1` load cold.
 * `u1` and `u3` hold an image each, as blob references the way a written
 * session holds them, and `a2` a signed tool call with {@link SIGNED_IMAGE};
 * `a1` and `a3` hold text a full write cuts. Ends at `u4`.
 */
function writeImageSession(dir: string, images: [StoredImage, StoredImage]): Promise<string> {
	const user = (id: string, image?: StoredImage): FixtureRecord => ({
		type: "message",
		id,
		message: {
			role: "user",
			content: [
				{ type: "text", text: `${id} ${BODY}` },
				...(image ? [{ type: "image", data: image.ref, mimeType: "image/png" }] : []),
			],
			timestamp: 1,
		},
	});
	const reply = (id: string, text = BODY): FixtureRecord => ({
		type: "message",
		id,
		message: assistant(`${id} ${text}`),
	});
	return writeTranscript(dir, [
		user("u1", images[0]),
		reply("a1", UNCUT_TEXT),
		user("u2"),
		{ type: "compaction", id: "c1", summary: `c1 ${BODY}`, firstKeptEntryId: "u2", tokensBefore: 1000 },
		{
			type: "message",
			id: "a2",
			message: {
				...assistant(`a2 ${BODY}`),
				content: [
					{ type: "text", text: `a2 ${BODY}` },
					{
						type: "toolCall",
						id: "call-a2",
						name: "inspect",
						arguments: { images: [{ data: SIGNED_IMAGE, mimeType: "image/png" }] },
						thoughtSignature: "signature-a2",
					},
				],
			},
		},
		user("u3", images[1]),
		reply("a3", UNCUT_TEXT),
		user("u4"),
	]);
}

/** A `tool_result_prune` record that blanks `r1` of {@link writeToolResultSession}. */
const R1_PRUNE = {
	type: "custom",
	customType: "tool_result_prune",
	id: "p1",
	data: { results: [{ entryId: "r1", notice: "[r1 pruned]", prunedAt: 7 }] },
};

/** An `entry_patch` record that sets the content of `r2` of {@link writeToolResultSession}. */
const R2_PATCH = {
	type: "custom",
	customType: "entry_patch",
	id: "x1",
	data: { patches: [{ entryId: "r2", message: { content: [{ type: "text", text: "r2 patched" }] } }] },
};

/**
 * A session whose compaction `c1` keeps `u2` on: before the cut, `r1` and
 * `r2`, tool results holding an image each as a blob reference the way a
 * written session holds them, load cold, and `records` follow `r2`. Ends at
 * `a3`.
 */
function writeToolResultSession(
	dir: string,
	images: [StoredImage, StoredImage],
	records: readonly FixtureRecord[] = [],
): Promise<string> {
	const call = (id: string, callId: string): FixtureRecord => ({
		type: "message",
		id,
		message: {
			...assistant(`${id} ${BODY}`),
			content: [{ type: "toolCall", id: callId, name: "inspect", arguments: {} }],
			stopReason: "toolUse",
		},
	});
	const result = (id: string, callId: string, image: StoredImage): FixtureRecord => ({
		type: "message",
		id,
		message: {
			role: "toolResult",
			toolCallId: callId,
			toolName: "inspect",
			content: [
				{ type: "text", text: `${id} ${BODY}` },
				{ type: "image", data: image.ref, mimeType: "image/png" },
			],
			isError: false,
			timestamp: 2,
		},
	});
	return writeTranscript(dir, [
		{ type: "message", id: "u1", message: { role: "user", content: `u1 ${BODY}`, timestamp: 1 } },
		call("a1", "call-1"),
		result("r1", "call-1", images[0]),
		call("a2", "call-2"),
		result("r2", "call-2", images[1]),
		...records,
		{ type: "message", id: "u2", message: { role: "user", content: `u2 ${BODY}`, timestamp: 3 } },
		{ type: "compaction", id: "c1", summary: `c1 ${BODY}`, firstKeptEntryId: "u2", tokensBefore: 1000 },
		{ type: "message", id: "a3", message: assistant(`a3 ${BODY}`) },
	]);
}

describe("cold entry store", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("keeps entries before the cut cold except the kinds kept whole, and serves a read from the record once", async () => {
		using dir = TempDir.createSync("@omp-cold-entries-");
		const manager = await open(await writeSession(dir.path()));

		const before = manager.coldStoreStats();
		expect(before.coldEntries).toBe(2);
		expect(before.storeBytes).toBeGreaterThan(0);
		expect(before.materializations).toBe(0);

		expect(textOf(entry(manager, "u1"))).toBe(`u1 ${BODY}`);
		expect(textOf(entry(manager, "u1"))).toBe(`u1 ${BODY}`);
		expect(manager.coldStoreStats().materializations).toBe(1);

		const modelChange = entry(manager, "m1");
		expect(Object.getOwnPropertyDescriptor(modelChange, "model")?.get).toBeUndefined();
		expect(manager.buildSessionContext().messages.map(message => message.role)).toEqual([
			"compactionSummary",
			"user",
			"assistant",
		]);
	});

	it("serializes every entry exactly as a manager holding every entry does", async () => {
		using dir = TempDir.createSync("@omp-cold-entries-");
		const file = await writeSession(dir.path());
		const cold = await open(file);
		const whole = await open(file, false);
		expect(cold.coldStoreStats().coldEntries).toBeGreaterThan(0);
		expect(whole.coldStoreStats().coldEntries).toBe(0);

		expect(cold.getEntries().map(found => JSON.stringify(found))).toEqual(
			whole.getEntries().map(found => JSON.stringify(found)),
		);
		expect(cold.getEntries().map(found => structuredClone(found))).toEqual(
			whole.getEntries().map(found => structuredClone(found)),
		);
		expect({ ...messageOf(entry(cold, "a1")) }).toEqual({ ...messageOf(entry(whole, "a1")) });
	});

	it("keeps each entry and its message the same objects while they go cold and whole", async () => {
		using dir = TempDir.createSync("@omp-cold-entries-");
		const manager = await open(await writeSession(dir.path()));
		const view = manager.getBranchView();
		const a2 = entry(manager, "a2");
		const a2Message = messageOf(a2);

		const a3 = manager.appendMessage(assistant(`a3 ${BODY}`));
		manager.appendCompaction(`c2 ${BODY}`, undefined, a3, 2000);
		manager.buildSessionContext();
		expect(manager.coldStoreStats().coldEntries).toBeGreaterThan(2);

		expect(entry(manager, "a2")).toBe(a2);
		expect(messageOf(a2)).toBe(a2Message);
		expect(view).toContain(a2);
		expect(textOf(a2)).toBe(`a2 ${BODY}`);
	});

	it("moves the cut to the new compaction once the context is rebuilt from it", async () => {
		using dir = TempDir.createSync("@omp-cold-entries-");
		const manager = await open(await writeSession(dir.path()));
		expect(manager.coldStoreStats().coldEntries).toBe(2);

		const a3 = manager.appendMessage(assistant(`a3 ${BODY}`));
		manager.appendCompaction(`c2 ${BODY}`, undefined, a3, 2000);
		const context = manager.buildSessionContext();

		// u1, a1, u2, c1 and a2 now lie before the cut at a3.
		expect(manager.coldStoreStats().coldEntries).toBe(5);
		expect(context.messages.map(message => message.role)).toEqual(["compactionSummary", "assistant"]);
		expect(textOf(entry(manager, a3))).toBe(`a3 ${BODY}`);
		expect(Object.getOwnPropertyDescriptor(messageOf(entry(manager, a3)), "content")?.get).toBeUndefined();

		// Back on the older compaction's branch, its kept entries are whole again;
		// a3 and c2, off the current path after the move, are cold with u1 and a1.
		manager.branch("a2");
		manager.buildSessionContext();
		expect(manager.coldStoreStats().coldEntries).toBe(4);
	});

	it("returns frozen values from a cold body, so a nested write fails loudly", async () => {
		using dir = TempDir.createSync("@omp-cold-entries-");
		const manager = await open(await writeSession(dir.path()));
		const content = contentOf(entry(manager, "a1")) as TextContent[];

		expect(() => {
			content[0]!.text = "changed";
		}).toThrow(TypeError);
		expect(() => content.push({ type: "text", text: "more" })).toThrow(TypeError);
		expect(textOf(entry(manager, "a1"))).toBe(`a1 ${BODY}`);
	});

	// A transcript line holds JSON as deep as JSON.parse reads; JSON.stringify and a recursive walk stop far short of it.
	it("resumes an entry before the cut nested deeper than JSON.stringify recurses cold, and reads it back", async () => {
		using dir = TempDir.createSync("@omp-cold-entries-");
		const manager = await open(await writeDeepSession(dir.path(), { compacted: true }));
		const r1 = entry(manager, "r1");

		expect(isColdEntry(r1)).toBe(true);
		expect(nestingOf(toolResultOf(r1).details)).toEqual({ levels: DEEP_LEVELS, bottom: { leaf: "bottom" } });
		expect(toolResultOf(r1).content).toEqual([{ type: "text", text: `r1 ${BODY}` }]);
		await manager.close();
	});

	it("moves an entry nested deeper than JSON.stringify recurses out of memory at a compaction, and reads it back", async () => {
		using dir = TempDir.createSync("@omp-cold-entries-");
		const manager = await open(await writeDeepSession(dir.path(), { compacted: false }));
		expect(isColdEntry(entry(manager, "r1"))).toBe(false);

		manager.appendCompaction(`c1 ${BODY}`, undefined, "u2", 1000);
		manager.buildSessionContext();
		const r1 = entry(manager, "r1");
		expect(isColdEntry(r1)).toBe(true);
		expect(nestingOf(toolResultOf(r1).details)).toEqual({ levels: DEEP_LEVELS, bottom: { leaf: "bottom" } });
		expect(toolResultOf(r1).content).toEqual([{ type: "text", text: `r1 ${BODY}` }]);
		await manager.close();
	});

	for (const compacted of [true, false]) {
		// Each load of the cold variant spends about 1.5 s in JSON.stringify on `r1`'s record before the writer that
		// keeps its own stack writes it.
		it(`rewrites a session holding ${compacted ? "a cold" : "a whole"} entry nested deeper than JSON.stringify recurses, and a resume reads it back`, async () => {
			using dir = TempDir.createSync("@omp-cold-entries-");
			const file = await writeDeepSession(dir.path(), { compacted, jsonlEvents: true });
			const manager = await open(file);
			expect(isColdEntry(entry(manager, "r1"))).toBe(compacted);

			await manager.rewriteEntries();
			await manager.close();
			// The written line went through persistence, which leaves raw subprocess events out at every depth.
			expect(await Bun.file(file).text()).not.toContain("jsonlEvents");
			const reopened = await open(file);
			const message = toolResultOf(entry(reopened, "r1"));
			expect(nestingOf(message.details)).toEqual({ levels: DEEP_LEVELS, bottom: { leaf: "bottom" } });
			expect(message.content).toEqual([{ type: "text", text: `r1 ${BODY}` }]);
			await reopened.close();
		}, 20_000);
	}

	it("masks a secret at the bottom of an entry nested deeper than JSON.stringify recurses when it rewrites the session", async () => {
		using dir = TempDir.createSync("@omp-cold-entries-");
		const secret = "sk-deep-0123456789abcdef0123456789abcdef";
		await Bun.write(path.join(dir.path(), "secrets.yml"), "[]");
		const mask = new SessionStoreMasker({ env: () => ({ SERVICE_API_KEY: secret }), agentDir: dir.path() }).snapshot(
			dir.path(),
		);
		expect(mask.maskText(secret)).not.toBe(secret);
		vi.spyOn(SessionManager.prototype, "storeMask").mockReturnValue(mask);
		const file = await writeDeepSession(dir.path(), { compacted: false, bottom: { leaf: secret } });
		const manager = await open(file);

		await manager.rewriteEntries();
		await manager.close();
		expect(await Bun.file(file).text()).not.toContain(secret);
		const reopened = await open(file);
		const details = toolResultOf(entry(reopened, "r1")).details;
		expect(nestingOf(details)).toEqual({ levels: DEEP_LEVELS, bottom: { leaf: mask.maskText(secret) } });
		await reopened.close();
	});

	// The walks keep their own stack, so a cycle must end them as the end of the call stack ended the recursion.
	it("refuses a live entry holding a cycle at once when it writes or masks it", async () => {
		using dir = TempDir.createSync("@omp-cold-entries-");
		await Bun.write(path.join(dir.path(), "secrets.yml"), "[]");
		const held = "alpha-bravo-cycle-1234";
		const env = { SERVICE_API_KEY: held };
		const mask = new SessionStoreMasker({ env: () => env, agentDir: dir.path() }).snapshot(dir.path());
		expect(mask.empty).toBe(false);
		const details: Record<string, unknown> = { leaf: "bottom" };
		details.self = { details };
		const cyclic: SessionEntry = {
			type: "message",
			id: "r1",
			parentId: null,
			timestamp: TIMESTAMP,
			message: {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "inspect",
				content: [{ type: "text", text: "r1" }],
				details,
				isError: false,
				timestamp: 2,
			},
		};

		expect(() => prepareEntryForPersistence(cyclic, new BlobStore(dir.path()))).toThrow(TypeError);
		expect(() => maskSessionEntry(cyclic, mask)).toThrow(TypeError);
	});

	// An extension hook can put a bigint in an entry; a line holds it as its decimal string at any depth.
	it("writes a bigint at the bottom of an entry nested deeper than JSON.stringify recurses as its decimal string", () => {
		using dir = TempDir.createSync("@omp-cold-entries-");
		const entry: SessionEntry = {
			type: "message",
			id: "r1",
			parentId: null,
			timestamp: TIMESTAMP,
			message: {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "inspect",
				content: [{ type: "text", text: "r1" }],
				details: nestedChain({ leaf: 123n }),
				isError: false,
				timestamp: 2,
			},
		};

		const line = JSON.parse(persistedEntryText(entry, new BlobStore(dir.path())));
		expect(nestingOf(line.message.details)).toEqual({ levels: DEEP_LEVELS, bottom: { leaf: "123" } });
	});

	// A cold record holds an entry's images as blob references, as its session line does, at any depth.
	it("puts the image at the bottom of an entry nested deeper than JSON.stringify recurses in the blob store for its cold record", () => {
		using dir = TempDir.createSync("@omp-cold-entries-");
		const image = Buffer.alloc(3000, 7).toString("base64");
		const entry: SessionEntry = {
			type: "message",
			id: "r1",
			parentId: null,
			timestamp: TIMESTAMP,
			message: {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "inspect",
				content: [{ type: "text", text: "r1" }],
				details: nestedChain({ content: [{ type: "image", data: image, mimeType: "image/png" }] }),
				isError: false,
				timestamp: 2,
			},
		};

		const text = entryRecordText(entry, new BlobStore(dir.path()));
		expect(text).not.toContain(image);
		expect(nestingOf(JSON.parse(text).message.details)).toEqual({
			levels: DEEP_LEVELS,
			bottom: {
				content: [
					{
						type: "image",
						data: expect.stringMatching(new RegExp(`^${BLOB_PREFIX}[0-9a-f]{64}$`)),
						mimeType: "image/png",
					},
				],
			},
		});
	});

	it("resumes entries carrying a runtime nested deeper than JSON.stringify recurses, and reads it back", async () => {
		using dir = TempDir.createSync("@omp-cold-entries-");
		const runtime = nestedChain();
		const file = await writeTranscript(dir.path(), [
			{ type: "message", id: "u1", message: { role: "user", content: `u1 ${BODY}`, timestamp: 1 }, runtime },
			{ type: "message", id: "a1", message: assistant(`a1 ${BODY}`), runtime },
		]);
		const manager = await open(file);

		for (const id of ["u1", "a1"]) {
			expect(nestingOf(entry(manager, id).runtime)).toEqual({ levels: DEEP_LEVELS, bottom: { leaf: "bottom" } });
		}
		await manager.close();
	});

	it("makes a cold entry whole when one of its fields is assigned, and persists the write", async () => {
		using dir = TempDir.createSync("@omp-cold-entries-");
		const file = await writeSession(dir.path());
		const manager = await open(file);
		const a1 = entry(manager, "a1");
		const message = messageOf(a1);
		if (message.role !== "assistant") throw new Error("expected an assistant message");

		(message as AssistantMessage).content = [{ type: "text", text: "replaced" }];
		const stats = manager.coldStoreStats();
		expect(stats.coldEntries).toBe(1);
		expect(stats.hydrations).toBeGreaterThanOrEqual(1);
		expect(messageOf(entry(manager, "a1"))).toBe(message);
		(message.content[0] as TextContent).text = "edited in place";
		expect(message.usage.totalTokens).toBe(2);

		await manager.rewriteEntries();
		await manager.close();
		const reopened = await open(file, false);
		expect(textOf(entry(reopened, "a1"))).toBe("edited in place");
		expect(textOf(entry(reopened, "u1"))).toBe(`u1 ${BODY}`);
	});

	// Late usage lands on every turn's branch; a build after it must not walk every entry again for a cut that did not move.
	it("does not compute the cut again at the next build after a usage record appended off the current leaf", async () => {
		using dir = TempDir.createSync("@omp-cold-entries-");
		const manager = await open(await writeSession(dir.path()));
		manager.buildSessionContext();
		// A write makes a1 whole; it goes back to the store when the cut is applied again, or at a recool.
		const message = messageOf(entry(manager, "a1"));
		if (message.role !== "assistant") throw new Error("expected an assistant message");
		(message as AssistantMessage).content = [{ type: "text", text: `rewritten ${BODY}` }];
		expect(manager.coldStoreStats().coldEntries).toBe(1);

		const recorded = manager.appendModelUsage(
			{
				purpose: "title",
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-20250514",
				usage: usage(),
				stopReason: "stop",
			},
			{ sessionId: manager.getSessionId(), parentId: "u2" },
		);
		expect(recorded).toBeDefined();
		expect(manager.getLeafId()).toBe("a2");
		manager.buildSessionContext();
		expect(manager.coldStoreStats().coldEntries).toBe(1);

		// Control: the entry belongs in the store, so applying the cut would have cooled it.
		manager.recoolEntries();
		expect(manager.coldStoreStats().coldEntries).toBe(2);
	});

	// Re-answering an `ask` from /tree selects the new answer as the leaf; the request its branch reads must not stay compressed.
	it("makes the entries a re-answered ask's branch reads whole", async () => {
		using dir = TempDir.createSync("@omp-cold-entries-");
		const request = `request ${BODY}`;
		const answer = (text: string): ToolResultMessage => ({
			role: "toolResult",
			toolCallId: "call-ask",
			toolName: "ask",
			content: [{ type: "text", text }],
			isError: false,
			timestamp: 3,
		});
		const manager = await open(
			await writeTranscript(dir.path(), [
				{ type: "message", id: "request", message: { role: "user", content: request, timestamp: 1 } },
				{
					type: "message",
					id: "ask",
					message: {
						...assistant("ask"),
						content: [{ type: "toolCall", id: "call-ask", name: "ask", arguments: { question: "which?" } }],
						stopReason: "toolUse",
					},
				},
				{ type: "message", id: "old-answer", message: answer("old answer") },
				{ type: "message", id: "later", message: { role: "user", content: `later ${BODY}`, timestamp: 4 } },
				{ type: "compaction", id: "cut", summary: `cut ${BODY}`, firstKeptEntryId: "later", tokensBefore: 1000 },
			]),
		);
		manager.buildSessionContext();
		expect(isColdEntry(entry(manager, "request"))).toBe(true);

		const next = manager.appendMessageToBranch(answer("replacement"), "ask", { preserveActiveLeaf: false });
		manager.branch(next);
		const context = manager.buildSessionContext();

		expect(context.messages.map(message => message.role)).toEqual(["user", "assistant", "toolResult"]);
		expect(context.messages[0]).toMatchObject({ role: "user", content: request });
		expect(isColdEntry(entry(manager, "request"))).toBe(false);
		await manager.close();
	});

	it("applies updateEntryBody to a cold entry's nested values and keeps the entry cold", async () => {
		using dir = TempDir.createSync("@omp-cold-entries-");
		const manager = await open(await writeSession(dir.path()));

		manager.updateEntryBody("a1", target => {
			const content = contentOf(target) as TextContent[];
			content[0]!.text = `updated ${BODY}`;
		});

		expect(textOf(entry(manager, "a1"))).toBe(`updated ${BODY}`);
		expect(manager.coldStoreStats().coldEntries).toBe(2);
	});

	it("lets a clone read cold entries after the original manager is released", async () => {
		using dir = TempDir.createSync("@omp-cold-entries-");
		let original: SessionManager | undefined = await open(await writeSession(dir.path()));
		const clone = original.cloneCurrentSession({ persist: false });
		original.releaseRetainedEntries();
		original = undefined;
		await collectGarbage(() => false, 3);

		expect(clone.coldStoreStats().coldEntries).toBe(2);
		expect(textOf(entry(clone, "u1"))).toBe(`u1 ${BODY}`);
		expect(textOf(entry(clone, "a1"))).toBe(`a1 ${BODY}`);
	});

	it("lets a manager be collected while a retained cold entry still reads", async () => {
		using dir = TempDir.createSync("@omp-cold-entries-");
		const file = await writeSession(dir.path());
		const holdEntry = async () => {
			const manager = await open(file);
			manager.onPersistenceNotice(() => {}, { includeColdStore: true });
			const older = entry(manager, "u1");
			expect(isColdEntry(older)).toBe(true);
			return { older, manager: new WeakRef(manager) };
		};
		const held = await holdEntry();
		await collectGarbage(() => false, 10);
		expect(held.manager.deref()).toBeUndefined();
		expect(textOf(held.older)).toBe(`u1 ${BODY}`);
	});

	it.skipIf(!HAS_PROC_FD)(
		"leaves no store file in the directory and closes its descriptor once the last cold entry is gone",
		async () => {
			using dir = TempDir.createSync("@omp-cold-entries-");
			const file = await writeSession(dir.path());
			const before = coldStoreDescriptors();

			const opened = async (): Promise<string[]> => {
				const manager = await open(file);
				expect(manager.coldStoreStats().coldEntries).toBe(2);
				const added = [...coldStoreDescriptors()].filter(([fd, target]) => before.get(fd) !== target);
				expect(added).toHaveLength(1);
				const [fd, target] = added[0]!;
				expect(target.endsWith(" (deleted)")).toBe(true);
				expect(fs.readdirSync(COLD_DIR)).not.toContain(path.basename(target.replace(/ \(deleted\)$/, "")));
				manager.releaseRetainedEntries();
				return [fd, target];
			};
			const [fd, target] = await opened();

			const stillOpen = () => coldStoreDescriptors().get(fd) === target;
			await collectGarbageWithin(() => !stillOpen(), 10_000);
			expect(stillOpen()).toBe(false);
		},
		30_000,
	);

	it.skipIf(!HAS_PROC_FD)(
		"opens its store in a directory of the account's own that no other account can enter",
		async () => {
			using dir = TempDir.createSync("@omp-cold-entries-");
			using tmp = TempDir.createSync("@omp-cold-tmpdir-");
			const file = await writeSession(dir.path());
			vi.spyOn(os, "tmpdir").mockReturnValue(tmp.path());
			const coldDir = coldDirIn(tmp.path());

			const manager = await open(file);
			expect(manager.coldStoreStats().coldEntries).toBe(2);
			expect(coldStoreDescriptors(coldDir).size).toBe(1);
			expect(fs.statSync(coldDir).mode & 0o777).toBe(0o700);
			expect(textOf(entry(manager, "u1"))).toBe(`u1 ${BODY}`);
		},
	);

	it("resolves the image reference a loaded entry's runtime holds", async () => {
		// If this regresses, a resumed entry whose runtime holds a provider image URL keeps that image's
		// `blob:sha256:` reference in memory, where the same value in any other field gets its data URL back.
		using dir = TempDir.createSync("@omp-cold-entries-");
		const dataUrl = `data:image/png;base64,${Buffer.alloc(48, 5).toString("base64")}`;
		const runtime = {
			version: "18.18.6",
			image_url: externalizeImageDataUrlSync(new BlobStore(getBlobsDir()), dataUrl),
		};
		const file = await writeTranscript(dir.path(), [
			{ type: "message", id: "u1", runtime, message: { role: "user", content: "u1", timestamp: 1 } },
			{ type: "message", id: "u2", runtime, message: { role: "user", content: "u2", timestamp: 2 } },
		]);
		const manager = await open(file);

		const imageOf = (id: string): unknown => {
			const held = entry(manager, id).runtime;
			return held === undefined ? undefined : Reflect.get(held, "image_url");
		};
		expect([imageOf("u1"), imageOf("u2")]).toEqual([dataUrl, dataUrl]);
		await manager.close();
	});

	it("gives a mentioned file's recording back whole, cold and whole", async () => {
		// If this regresses, a recording past the length a line keeps of any other text ends in the middle after a resume.
		using dir = TempDir.createSync("@omp-cold-entries-");
		const data = Buffer.alloc(401_000, 9).toString("base64");
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		const mention = manager.appendMessage({
			role: "fileMention",
			files: [{ path: "sample.wav", content: "", audio: { type: "audio", data, mimeType: "audio/wav" } }],
			timestamp: 1,
		});
		const kept = manager.appendMessage({ role: "user", content: "what is said?", timestamp: 2 });
		manager.appendCompaction("summary", undefined, kept, 1000);
		await manager.ensureOnDisk();
		await manager.close();
		for (const coldStore of [true, false]) {
			const resumed = await SessionManager.open(manager.getSessionFile()!, undefined, new FileSessionStorage(), {
				suppressBreadcrumb: true,
				coldStore,
			});
			try {
				const found = entry(resumed, mention);
				expect(isColdEntry(found)).toBe(coldStore);
				if (found.type !== "message" || found.message.role !== "fileMention")
					throw new Error("Expected the mention");
				// Compared as a boolean: a failure would print the recording.
				expect(found.message.files[0]?.audio?.data === data).toBe(true);
			} finally {
				await resumed.close();
			}
		}
	});

	// /resume --from-claude persists an imported in-memory session; that live session must still free older bodies.
	it("cools the entries before the cut of a copy persisted from an in-memory session", async () => {
		using dir = TempDir.createSync("@omp-cold-entries-");
		const source = SessionManager.inMemory(dir.path());
		source.appendMessage({ role: "user", content: `u1 ${BODY}`, timestamp: 1 });
		source.appendMessage(assistant(`a1 ${BODY}`));
		const u2 = source.appendMessage({ role: "user", content: `u2 ${BODY}`, timestamp: 3 });
		source.appendCompaction(`c1 ${BODY}`, undefined, u2, 1000);
		source.appendMessage(assistant(`a2 ${BODY}`));
		expect(source.coldStoreStats().coldEntries).toBe(0);

		const copy = await source.persistCopy(
			{ sessionDir: path.join(dir.path(), "sessions"), suppressBreadcrumb: true },
			new FileSessionStorage(),
		);
		try {
			expect(copy.buildSessionContext().messages.map(message => message.role)).toEqual([
				"compactionSummary",
				"user",
				"assistant",
			]);
			expect(copy.coldStoreStats().coldEntries).toBe(2);
		} finally {
			await copy.close();
		}
	});

	// /resume --from-claude persists an imported in-memory session, which holds what its source transcript held: a
	// tool's result nests as deep as `JSON.parse` reads.
	it("persists a copy of an in-memory session holding an entry nested deeper than JSON.stringify recurses", async () => {
		using dir = TempDir.createSync("@omp-cold-entries-");
		const source = SessionManager.inMemory(dir.path());
		source.appendMessage({ role: "user", content: "u1", timestamp: 1 });
		const r1 = source.appendMessage({
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "inspect",
			content: [{ type: "text", text: "r1" }],
			details: nestedChain(),
			isError: false,
			timestamp: 2,
		});

		const copy = await source.persistCopy(
			{ sessionDir: path.join(dir.path(), "sessions"), suppressBreadcrumb: true },
			new FileSessionStorage(),
		);
		const file = copy.getSessionFile();
		await copy.close();
		if (!file) throw new Error("the copy has no session file");
		const reopened = await open(file);
		expect(nestingOf(toolResultOf(entry(reopened, r1)).details)).toEqual({
			levels: DEEP_LEVELS,
			bottom: { leaf: "bottom" },
		});
		await reopened.close();
	}, 20_000);

	// bash detach on /delete keeps a clone of the dropped session; closing both must free the store's disk now.
	it.skipIf(!HAS_PROC_FD)(
		"closes the store once the manager and a clone made without persistence are both closed",
		async () => {
			using dir = TempDir.createSync("@omp-cold-entries-");
			using tmp = TempDir.createSync("@omp-cold-tmpdir-");
			const file = await writeSession(dir.path());
			vi.spyOn(os, "tmpdir").mockReturnValue(tmp.path());
			const coldDir = coldDirIn(tmp.path());

			const manager = await open(file);
			const clone = manager.cloneCurrentSession({ persist: false });
			expect(clone.coldStoreStats().coldEntries).toBe(2);
			expect(coldStoreDescriptors(coldDir).size).toBe(1);
			await manager.close();
			expect(coldStoreDescriptors(coldDir).size).toBe(1);
			await clone.close();
			expect(coldStoreDescriptors(coldDir).size).toBe(0);
		},
	);

	// If this regresses, a session where the platform gives no account id (Windows) writes its older
	// entries unmasked to a file under the temporary directory, which takes that directory's access list,
	// and no directory owner can be checked against an account id there.
	it("keeps older entries compressed in memory without an account id, making no file under the temporary directory", async () => {
		using dir = TempDir.createSync("@omp-cold-entries-");
		using tmp = TempDir.createSync("@omp-cold-tmpdir-");
		const file = await writeSession(dir.path());
		vi.spyOn(os, "tmpdir").mockReturnValue(tmp.path());
		withoutAccountId();

		const manager = await open(file);
		try {
			const { coldEntries, storeInMemory } = manager.coldStoreStats();
			expect({
				coldEntries,
				storeInMemory,
				underTmp: fs.readdirSync(tmp.path()),
				u1: textOf(entry(manager, "u1")),
			}).toEqual({ coldEntries: 2, storeInMemory: true, underTmp: [], u1: `u1 ${BODY}` });
		} finally {
			await manager.close();
		}
	});

	// If this regresses, a record read after its store closed reads the store's descriptor number, which
	// the process can have given to another file since, and parses that file's bytes as the entry.
	it.skipIf(process.getuid === undefined)("refuses a read of a record from its file once the store closed", () => {
		using tmp = TempDir.createSync("@omp-cold-closed-");
		const store = ColdEntryStore.open(new BlobStore(tmp.join("blobs")));
		const record = store.append(Buffer.from(JSON.stringify({ type: "custom", id: "c1", data: BODY })));
		const before = store.parse(record, false);
		store.close();

		expect({ inMemory: store.inMemory, before }).toEqual({
			inMemory: false,
			before: { type: "custom", id: "c1", data: BODY },
		});
		expect(() => store.parse(record, false)).toThrow("read after its session closed");
	});

	it.skipIf(!HAS_PROC_FD)("releases a file with no committed records and never retries a later failure", () => {
		using tmp = TempDir.createSync("@omp-cold-empty-file-");
		vi.spyOn(os, "tmpdir").mockReturnValue(tmp.path());
		const store = ColdEntryStore.open(new BlobStore(tmp.join("blobs")));
		const dir = coldDirIn(tmp.path());
		const original = [...coldStoreDescriptors(dir).values()][0];
		expect(original).toBeDefined();
		const writeSync = fs.writeSync;
		let partial = false;
		let laterRefusals = 0;
		let refuseLater = false;
		vi.spyOn(fs, "writeSync").mockImplementation(((fd: number, data: unknown, ...args: unknown[]) => {
			const file = coldStoreDescriptors(dir).get(String(fd));
			if (file === original && !partial) {
				partial = true;
				return Reflect.apply(writeSync, fs, [fd, data, args[0], 1, args[2]]) as number;
			}
			if (file && (file === original || refuseLater)) {
				if (refuseLater) laterRefusals++;
				throw new Error("ENOSPC: no space left on device, write");
			}
			return Reflect.apply(writeSync, fs, [fd, data, ...args]) as number;
		}) as typeof fs.writeSync);
		try {
			const first = store.append(Buffer.from('{"id":"first"}'));
			expect(store.parse(first, false)).toEqual({ id: "first" });
			const replacement = [...coldStoreDescriptors(dir).values()];
			expect(replacement).toHaveLength(1);
			expect(replacement).not.toContain(original);
			refuseLater = true;
			const second = store.append(Buffer.from('{"id":"second"}'));
			expect(store.parse(second, false)).toEqual({ id: "second" });
			expect(store.parse(first, false)).toEqual({ id: "first" });
			expect(store.inMemory).toBe(true);
			expect(laterRefusals).toBe(1);
			expect([...coldStoreDescriptors(dir).values()]).toEqual(replacement);
		} finally {
			store.close();
		}
		expect(coldStoreDescriptors(dir).size).toBe(0);
	});

	// If this regresses, a store kept in memory puts a large tool result in one block with the records
	// before it, and each read of one of those records decompresses the large one with it.
	it("gives a record larger than a batch a block of its own, so a read of the record before it decompresses only that one", () => {
		using tmp = TempDir.createSync("@omp-cold-batch-");
		withoutAccountId();
		const store = ColdEntryStore.open(new BlobStore(tmp.join("blobs")));
		try {
			const user = (id: string, content: string): SessionEntry => ({
				type: "message",
				id,
				parentId: null,
				timestamp: TIMESTAMP,
				message: { role: "user", content, timestamp: 1 },
			});
			const small = user("small", `small ${BODY}`);
			const large = user("large", "z".repeat(2 * 1024 * 1024));
			const after = user("after", `after ${BODY}`);
			const recordBytes = [small, large].map(record => Buffer.byteLength(JSON.stringify(record)));
			const compress = vi.spyOn(Bun, "zstdCompressSync");
			const decompress = vi.spyOn(Bun, "zstdDecompressSync");
			for (const record of [small, large, after]) {
				expect(convertToColdEntry(record, () => store, { imagesExternalized: true })).toBe(true);
			}

			const smallText = textOf(small);
			const decompressedForSmall = decompress.mock.results.map(result => (result.value as Uint8Array).byteLength);
			expect({
				store: store.inMemory,
				blocks: compress.mock.calls.map(([data]) => Buffer.byteLength(data)),
				decompressedForSmall,
				smallText,
				largeLength: textOf(large).length,
				afterText: textOf(after),
			}).toEqual({
				store: true,
				blocks: recordBytes,
				decompressedForSmall: [recordBytes[0]],
				smallText: `small ${BODY}`,
				largeLength: 2 * 1024 * 1024,
				afterText: `after ${BODY}`,
			});
		} finally {
			store.close();
		}
	});

	// If this regresses, the records of the entries a compaction cools stay in memory as their bytes, each
	// entry's text whole, until later records fill a batch: the turns before the cut stay held after it.
	it.skipIf(!HAS_PROC_FD || process.getuid === undefined)(
		"writes the records a pass gathered to the store's file once the pass ends",
		async () => {
			using tmp = TempDir.createSync("@omp-cold-pass-");
			vi.spyOn(os, "tmpdir").mockReturnValue(tmp.path());
			const coldDir = coldDirIn(tmp.path());
			const store = ColdEntryStore.open(new BlobStore(tmp.join("blobs")));
			try {
				const { records, bytes, inPass } = appendInOnePass(store, () => storeFileBytes(coldDir));
				await endOfPasses();
				expect({
					inMemory: store.inMemory,
					inPass,
					afterPass: storeFileBytes(coldDir),
					read: records.map(record => store.parse(record, false).id),
				}).toEqual({ inMemory: false, inPass: 0, afterPass: bytes, read: ["c1", "c2", "c3"] });
			} finally {
				store.close();
			}
		},
	);

	// If this regresses, a store kept in memory holds the records of the entries a compaction cools as their
	// bytes, uncompressed, until later records fill a block.
	it("compresses the records a pass gathered into one block once the pass ends, when the store keeps them in memory", async () => {
		using tmp = TempDir.createSync("@omp-cold-pass-");
		withoutAccountId();
		const store = ColdEntryStore.open(new BlobStore(tmp.join("blobs")));
		try {
			const compress = vi.spyOn(Bun, "zstdCompressSync");
			const { records, bytes, inPass } = appendInOnePass(store, () => compress.mock.calls.length);
			await endOfPasses();
			expect({
				inMemory: store.inMemory,
				inPass,
				blocks: compress.mock.calls.map(([data]) => Buffer.byteLength(data)),
				read: records.map(record => store.parse(record, false).id),
			}).toEqual({ inMemory: true, inPass: 0, blocks: [bytes], read: ["c1", "c2", "c3"] });
		} finally {
			store.close();
		}
	});

	// If this regresses, a record a pass gathered stays unwritten past the pass, until its first read writes it: a
	// disk that filled meanwhile fails that write, and a warning's sink that closes the store there (one that ends
	// the session on a full disk) leaves a record its caller already holds (an entry gone cold, a record a store's
	// rewrite moved) unreadable. Once its pass ends the record must be in the store's file. The control reads the
	// record in its own pass, so the read writes it into the full disk: the sink closes the store, and the read
	// fails by name.
	for (const arm of ["after its pass", "in its pass (control)"] as const) {
		it.skipIf(process.getuid === undefined)(
			`reads a record back when the disk fills once the record's pass ended and a warning's sink closes the store (read ${arm})`,
			async () => {
				using tmp = TempDir.createSync("@omp-cold-later-");
				vi.spyOn(os, "tmpdir").mockReturnValue(tmp.path());
				const store = ColdEntryStore.open(new BlobStore(tmp.join("blobs")));
				const data = Buffer.from(JSON.stringify({ type: "custom", id: "kept", data: BODY }));
				let warnings = 0;
				const dropSink = logger.registerLogSink(event => {
					if (!event.message.includes("writing their store failed")) return;
					warnings++;
					store.close();
				});
				try {
					const record = store.append(data);
					if (arm === "after its pass") await endOfPasses();
					// The disk fills now: a write of the record from here on fails.
					fillDisk(written => written.equals(data));
					const read = outcomeOf(() => String(store.parse(record, false).id));
					expect({ warnings, read, writable: store.writable, inMemory: store.inMemory }).toEqual(
						arm === "after its pass"
							? { warnings: 0, read: "kept", writable: true, inMemory: false }
							: {
									warnings: 1,
									read: "An older session entry was read after its session closed.",
									writable: false,
									inMemory: true,
								},
					);
				} finally {
					dropSink();
					store.close();
				}
			},
		);
	}

	// If this regresses, a warning's sink that appends to a store while that store's write fails (a sink that
	// keeps the warnings as session entries) gets its record indexed over the failed batch: the record of the
	// failed batch is missing from its store, or a cold entry reads as another one, with no error. A read of a
	// gathered record writes its batch, as a file store's read does. The control is the same sink appending to
	// another store.
	for (const target of ["same", "other"] as const) {
		it.skipIf(process.getuid === undefined)(
			`keeps a record a warning's sink appends during a failed write out of the failed batch (sink appends to the ${target} store)`,
			() => {
				using tmp = TempDir.createSync("@omp-cold-reenter-");
				vi.spyOn(os, "tmpdir").mockReturnValue(tmp.path());
				const blobs = new BlobStore(tmp.join("blobs"));
				const failing = ColdEntryStore.open(blobs);
				const other = ColdEntryStore.open(blobs);
				const appendTo = target === "same" ? failing : other;
				const one = Buffer.from(JSON.stringify({ type: "custom", id: "one" }));
				const two = Buffer.from(JSON.stringify({ type: "custom", id: "two" }));
				let refused = 0;
				fillDisk(data => {
					if (!data.equals(one)) return false;
					refused++;
					return true;
				});
				const compress = vi.spyOn(Bun, "zstdCompressSync");
				let appended: ColdRecord | undefined;
				const dropSink = logger.registerLogSink(event => {
					if (event.message.includes("writing their store failed")) appended = appendTo.append(two);
				});
				/** The id `record` reads back as, or the message of what the read threw. */
				const idOf = (store: ColdEntryStore, record: ColdRecord): string =>
					outcomeOf(() => String(store.parse(record, false).id));
				try {
					const first = failing.append(one);
					// This read writes the gathered batch, whose write fails; the warning's sink appends meanwhile.
					const firstRead = idOf(failing, first);
					if (!appended) throw new Error("The warning's sink appended no record");
					expect({
						refused,
						inMemory: [failing.inMemory, other.inMemory],
						offsets: [first.offset, appended.offset],
						read: [firstRead, idOf(appendTo, appended), idOf(failing, first)],
						blocks: compress.mock.calls.map(([data]) => Buffer.byteLength(data)),
					}).toEqual({
						// The write, then the one retry in a new temporary file, both refused.
						refused: 2,
						inMemory: [true, false],
						offsets: [0, target === "same" ? one.length : 0],
						read: ["one", "two", "one"],
						blocks: [one.length],
					});
				} finally {
					dropSink();
					failing.close();
					other.close();
				}
			},
		);
	}

	// If this regresses, a warning's sink that appends to a store while that store's write fails at the end of a
	// pass (a sink that keeps the warnings as session entries) gets its record indexed over the failed batch: the
	// later cold entry reads as the earlier one, with no error; or the sink's record stays as bytes past the pass
	// that made it. The control is the same sink appending to another store.
	for (const target of ["same", "other"] as const) {
		it.skipIf(process.getuid === undefined)(
			`keeps a record a warning's sink appends during a failed write out of the failed batch, and writes it when its pass ends (sink appends to the ${target} store)`,
			async () => {
				using tmp = TempDir.createSync("@omp-cold-reenter-");
				vi.spyOn(os, "tmpdir").mockReturnValue(tmp.path());
				const blobs = new BlobStore(tmp.join("blobs"));
				const failing = ColdEntryStore.open(blobs);
				const other = ColdEntryStore.open(blobs);
				const appendTo = target === "same" ? failing : other;
				const one = Buffer.from(JSON.stringify({ type: "custom", id: "one" }));
				const two = Buffer.from(JSON.stringify({ type: "custom", id: "two" }));
				let refused = 0;
				fillDisk(data => {
					if (!data.equals(one)) return false;
					refused++;
					return true;
				});
				const compress = vi.spyOn(Bun, "zstdCompressSync");
				let appended: ColdRecord | undefined;
				const dropSink = logger.registerLogSink(event => {
					if (event.message.includes("writing their store failed")) appended = appendTo.append(two);
				});
				try {
					const first = failing.append(one);
					await endOfPasses();
					if (!appended) throw new Error("The warning's sink appended no record");
					expect({
						refused,
						inMemory: [failing.inMemory, other.inMemory],
						offsets: [first.offset, appended.offset],
						// The later record first: a lost earlier record cannot hide a wrong later one.
						read: [appendTo.parse(appended, false).id, failing.parse(first, false).id],
						blocks: compress.mock.calls.map(([data]) => Buffer.byteLength(data)),
					}).toEqual({
						// The write, then the one retry in a new temporary file, both refused.
						refused: 2,
						inMemory: [true, false],
						offsets: [0, target === "same" ? one.length : 0],
						read: ["two", "one"],
						blocks: target === "same" ? [one.length, two.length] : [one.length],
					});
				} finally {
					dropSink();
					failing.close();
					other.close();
				}
			},
		);
	}

	// If this regresses, a warning's sink that closes a store while that store's write fails (a sink that ends the
	// session on a full disk) lets the append or the read that started the write go on as if nothing happened: the
	// append hands back a record the closed store cannot read, which the caller learns of only when the entry is
	// gone. Each must fail by name. The append of "next batch" writes the batch before its record, "own batch" the
	// batch its record fills; "read" reads a record still gathered, which writes its batch; "entry" makes an entry
	// cold with that append, and the entry stays whole. The controls are the same sink leaving the store open: the
	// append returns a record, and both records read back; the entry goes cold and reads back.
	const closedDuringAppend = "A cold entry store closed while it took a record, so the record was not kept.";
	const readAfterClose = "An older session entry was read after its session closed.";
	const arms = ["next batch", "own batch", "read", "entry", "open (control)", "entry, open (control)"] as const;
	for (const arm of arms) {
		it.skipIf(process.getuid === undefined)(
			`fails by name when a warning's sink closes the store inside the failed write it started (${arm})`,
			() => {
				using tmp = TempDir.createSync("@omp-cold-close-");
				vi.spyOn(os, "tmpdir").mockReturnValue(tmp.path());
				const store = ColdEntryStore.open(new BlobStore(tmp.join("blobs")));
				// "own batch" appends one record past the batch's size; the others two that take it past together.
				const size = arm === "own batch" ? 1_100_000 : 700_000;
				const refused = Buffer.from(JSON.stringify({ type: "custom", id: "refused", data: "a".repeat(size) }));
				const later = Buffer.from(JSON.stringify({ type: "custom", id: "later", data: "b".repeat(610_000) }));
				fillDisk(data => data.equals(refused));
				let warnings = 0;
				const dropSink = logger.registerLogSink(event => {
					if (!event.message.includes("writing their store failed")) return;
					warnings++;
					if (!arm.endsWith("(control)")) store.close();
				});
				try {
					let result: string;
					if (arm === "own batch") {
						result = outcomeOf(() => `appended at ${store.append(refused).offset}`);
					} else if (arm === "read") {
						const record = store.append(refused);
						result = outcomeOf(() => String(store.parse(record, false).id));
					} else if (arm === "entry" || arm === "entry, open (control)") {
						store.append(refused);
						const entry: SessionEntry = {
							type: "message",
							id: "entry",
							parentId: null,
							timestamp: TIMESTAMP,
							message: { role: "user", content: "b".repeat(610_000), timestamp: 1 },
						};
						result = outcomeOf(() => {
							const converted = convertToColdEntry(entry, () => store, { imagesExternalized: true });
							const { length } = textOf(entry);
							return `converted ${converted}, cold ${isColdEntry(entry)}, ${length} characters`;
						});
					} else {
						const first = store.append(refused);
						result = outcomeOf(() => {
							const second = store.append(later);
							return `${store.parse(second, false).id} ${store.parse(first, false).id}`;
						});
					}
					const expected = {
						"next batch": closedDuringAppend,
						"own batch": closedDuringAppend,
						read: readAfterClose,
						entry: "converted false, cold false, 610000 characters",
						"open (control)": "later refused",
						"entry, open (control)": "converted true, cold true, 610000 characters",
					};
					expect({ warnings, result, writable: store.writable }).toEqual({
						warnings: 1,
						result: expected[arm],
						writable: arm.endsWith("(control)"),
					});
				} finally {
					dropSink();
					store.close();
				}
			},
		);
	}

	// If this regresses, an entry whose marks are read back through its cold accessors (a field the store takes holds
	// what its JSON text does not give back, here a text block's undefined signature) goes cold with its record still
	// gathered: the marks' read writes the batch, the failed write's warning lets a sink close the store (one that
	// ends the session on a full disk), and the read's error escapes the conversion with the entry's content behind
	// an accessor to the closed store. The conversion must return false and leave the entry as it was: its message
	// and content the same objects, held as data, in the same key order, and no hidden slot. The control is the same
	// sink leaving the store open: the entry goes cold and reads back.
	for (const arm of ["sink closes the store", "open (control)"] as const) {
		it.skipIf(process.getuid === undefined)(
			`leaves an entry whole when the read its marks make lets a warning's sink close the store (${arm})`,
			() => {
				using tmp = TempDir.createSync("@omp-cold-marks-");
				vi.spyOn(os, "tmpdir").mockReturnValue(tmp.path());
				const store = ColdEntryStore.open(new BlobStore(tmp.join("blobs")));
				const content: TextContent[] = [{ type: "text", text: "m".repeat(610_000), textSignature: undefined }];
				const message: AssistantMessage = { ...assistant(""), content };
				const entry: SessionEntry = { type: "message", id: "turn", parentId: null, timestamp: TIMESTAMP, message };
				const keys = [Object.keys(entry).join(), Object.keys(message).join()];
				// The disk is full: the write of the entry's record, the only one this large, fails.
				fillDisk(data => data.byteLength > 600_000);
				const open = arm === "open (control)";
				let warnings = 0;
				const dropSink = logger.registerLogSink(event => {
					if (!event.message.includes("writing their store failed")) return;
					warnings++;
					if (!open) store.close();
				});
				try {
					const converted = outcomeOf(() =>
						String(convertToColdEntry(entry, () => store, { imagesExternalized: true })),
					);
					expect({
						warnings,
						converted,
						writable: store.writable,
						cold: isColdEntry(entry),
						whole:
							Object.getOwnPropertyDescriptor(entry, "message")?.value === message &&
							Object.getOwnPropertyDescriptor(message, "content")?.value === content &&
							Object.getOwnPropertySymbols(entry).length + Object.getOwnPropertySymbols(message).length === 0,
						keys: [Object.keys(entry).join(), Object.keys(message).join()],
						length: outcomeOf(() => String(textOf(entry).length)),
					}).toEqual({
						warnings: 1,
						converted: String(open),
						writable: open,
						cold: open,
						whole: !open,
						keys,
						length: "610000",
					});
				} finally {
					dropSink();
					store.close();
				}
			},
		);
	}

	// If this regresses, a compression that throws after a failed write whose warning's sink closed the store (a sink
	// that ends the session on a full disk) escapes the append or the read that started the write as the
	// compression's error: the caller hears of a compression that left the records gathered, when the closed store
	// holds none. Each must fail as the closed store's. The control is the same sink leaving the store open: the
	// compression's error escapes the read, and the record, still gathered, reads back after it.
	const compressionArms = ["next batch", "own batch", "read", "read, open (control)"] as const;
	for (const arm of compressionArms) {
		it.skipIf(process.getuid === undefined)(
			`fails by name when a warning's sink closes the store inside a failed write whose compression throws (${arm})`,
			() => {
				using tmp = TempDir.createSync("@omp-cold-compress-");
				vi.spyOn(os, "tmpdir").mockReturnValue(tmp.path());
				const store = ColdEntryStore.open(new BlobStore(tmp.join("blobs")));
				// "own batch" appends one record past the batch's size; "next batch" two that take it past together.
				const size = arm === "own batch" ? 1_100_000 : 700_000;
				const refused = Buffer.from(JSON.stringify({ type: "custom", id: "refused", data: "a".repeat(size) }));
				const later = Buffer.from(JSON.stringify({ type: "custom", id: "later", data: "b".repeat(610_000) }));
				fillDisk(data => data.equals(refused));
				vi.spyOn(Bun, "zstdCompressSync").mockImplementation(() => {
					throw new Error("compression failed");
				});
				let warnings = 0;
				const dropSink = logger.registerLogSink(event => {
					if (!event.message.includes("writing their store failed")) return;
					warnings++;
					if (!arm.endsWith("(control)")) store.close();
				});
				try {
					let result: string;
					if (arm === "own batch") {
						result = outcomeOf(() => `appended at ${store.append(refused).offset}`);
					} else if (arm === "next batch") {
						store.append(refused);
						result = outcomeOf(() => `appended at ${store.append(later).offset}`);
					} else {
						const record = store.append(refused);
						const read = () => String(store.parse(record, false).id);
						result = `${outcomeOf(read)}; ${outcomeOf(read)}`;
					}
					const expected = {
						"next batch": closedDuringAppend,
						"own batch": closedDuringAppend,
						read: `${readAfterClose}; ${readAfterClose}`,
						"read, open (control)": "compression failed; refused",
					};
					expect({ warnings, result, writable: store.writable }).toEqual({
						warnings: 1,
						result: expected[arm],
						writable: arm.endsWith("(control)"),
					});
				} finally {
					dropSink();
					store.close();
				}
			},
		);
	}

	describe("full rewrites of entries with images", () => {
		const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
		let agentDir: TempDir;

		beforeEach(() => {
			agentDir = TempDir.createSync("@omp-cold-agent-");
			setAgentDir(agentDir.path());
		});

		afterEach(() => {
			if (originalAgentDir) {
				setAgentDir(originalAgentDir);
			} else {
				setAgentDir(path.join(getConfigRootDir(), "agent"));
				delete process.env.PI_CODING_AGENT_DIR;
			}
			agentDir.removeSync();
		});

		/**
		 * Compact after a new reply, with ids and clock fixed so two runs append the
		 * same entries: the cut moves to that reply, and `u2` to `u4`, whole in
		 * memory until now, go cold, `u1` and `a1` already being so.
		 */
		function compactDuringSession(manager: SessionManager): void {
			let uuids = 0;
			vi.spyOn(crypto, "randomUUID").mockImplementation(
				() => `00000000-0000-4000-8000-${(++uuids).toString(16).padStart(12, "0")}`,
			);
			setSystemTime(new Date("2026-01-02T00:00:00.000Z"));
			try {
				const a4 = manager.appendMessage(assistant(`a4 ${BODY}`));
				manager.appendCompaction(`c2 ${BODY}`, undefined, a4, 2000);
				manager.buildSessionContext();
			} finally {
				setSystemTime();
				vi.restoreAllMocks();
			}
		}

		it("write the bytes a manager holding every entry writes, images and cut text included", async () => {
			using dir = TempDir.createSync("@omp-cold-entries-");
			const images = storeImages();
			const file = await writeImageSession(dir.path(), images);
			const original = await Bun.file(file).bytes();
			const rewrite = async (coldStore: boolean): Promise<{ coldEntries: number; text: string }> => {
				await Bun.write(file, original);
				const manager = await open(file, coldStore);
				compactDuringSession(manager);
				const { coldEntries } = manager.coldStoreStats();
				await manager.rewriteEntries();
				await manager.close();
				return { coldEntries, text: await Bun.file(file).text() };
			};

			const withStore = await rewrite(true);
			const withoutStore = await rewrite(false);
			expect(withStore.coldEntries).toBe(8);
			expect(withoutStore.coldEntries).toBe(0);
			expect(withStore.text).toBe(withoutStore.text);
			for (const image of images) expect(withStore.text).toContain(image.ref);
			expect(withStore.text).toContain(SIGNED_IMAGE);
			expect(withStore.text.split(TRUNCATION_NOTICE)).toHaveLength(3);
		});

		it("leave the images of cold entries as blob references, reading and storing none of them again", async () => {
			using dir = TempDir.createSync("@omp-cold-entries-");
			const images = storeImages();
			const manager = await open(await writeImageSession(dir.path(), images));
			compactDuringSession(manager);
			expect(manager.coldStoreStats().coldEntries).toBe(8);

			const reads = vi.spyOn(BlobStore.prototype, "getSync");
			const stores = vi.spyOn(BlobStore.prototype, "putSync");
			await manager.rewriteEntries();
			const hashes = new Set(images.map(image => image.hash));
			expect(reads.mock.calls.filter(([hash]) => hashes.has(hash))).toEqual([]);
			expect(stores.mock.calls.filter(([data]) => images.some(image => data.equals(image.bytes)))).toEqual([]);
			const file = manager.getSessionFile();
			if (!file) throw new Error("Expected a session file");
			const text = await Bun.file(file).text();
			for (const image of images) expect(text).toContain(image.ref);
			await manager.close();
		});

		// If this regresses, every resume reads the images of every cold tool result a prune or patch
		// record names, which the record then replaces, until a full rewrite folds the records in.
		it("apply at a resume the prune and patch records of cold tool results without reading their images", async () => {
			using dir = TempDir.createSync("@omp-cold-entries-");
			const images = storeImages();
			const file = await writeToolResultSession(dir.path(), images, [R1_PRUNE, R2_PATCH]);
			const reads = vi.spyOn(BlobStore.prototype, "getSync");

			const manager = await open(file);
			try {
				const hashes = new Set(images.map(image => image.hash));
				const imageReads = reads.mock.calls.filter(([hash]) => hashes.has(hash));
				const r1 = messageOf(entry(manager, "r1"));
				const r2 = messageOf(entry(manager, "r2"));
				expect({
					imageReads,
					cold: ["r1", "r2"].map(id => isColdEntry(entry(manager, id))),
					r1: r1.role === "toolResult" ? { content: r1.content, prunedAt: r1.prunedAt } : undefined,
					r2: r2.role === "toolResult" ? r2.content : undefined,
				}).toEqual({
					imageReads: [],
					cold: [true, true],
					r1: { content: [{ type: "text", text: "[r1 pruned]" }], prunedAt: 7 },
					r2: [{ type: "text", text: "r2 patched" }],
				});
			} finally {
				await manager.close();
			}
		});

		// If this regresses, a session whose previous process, or another writer, appends a prune record
		// reads the images of the cold tool result the record names, which the record then replaces.
		it("apply a prune record another writer appends to a cold tool result without reading its image", async () => {
			using dir = TempDir.createSync("@omp-cold-entries-");
			const images = storeImages();
			const file = await writeToolResultSession(dir.path(), images);
			const manager = await open(file);
			try {
				const coldBefore = isColdEntry(entry(manager, "r1"));
				const prune = { ...R1_PRUNE, parentId: "a3", timestamp: TIMESTAMP };
				fs.appendFileSync(file, `${JSON.stringify(prune)}\n`);
				const reads = vi.spyOn(BlobStore.prototype, "getSync");
				// This manager's next append finds the record past what it wrote, and keeps it.
				manager.appendMessage({ role: "user", content: "next", timestamp: 4 });
				await manager.flush();

				const hashes = new Set(images.map(image => image.hash));
				const r1 = messageOf(entry(manager, "r1"));
				expect({
					coldBefore,
					adopted: manager.getEntry(R1_PRUNE.id) !== undefined,
					imageReads: reads.mock.calls.filter(([hash]) => hashes.has(hash)),
					coldAfter: isColdEntry(entry(manager, "r1")),
					r1: r1.role === "toolResult" ? { content: r1.content, prunedAt: r1.prunedAt } : undefined,
				}).toEqual({
					coldBefore: true,
					adopted: true,
					imageReads: [],
					coldAfter: true,
					r1: { content: [{ type: "text", text: "[r1 pruned]" }], prunedAt: 7 },
				});
			} finally {
				await manager.close();
			}
		});
	});

	describe("records read back with their images", () => {
		const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
		let agentDir: TempDir;

		beforeEach(() => {
			agentDir = TempDir.createSync("@omp-cold-agent-");
			setAgentDir(agentDir.path());
		});

		afterEach(() => {
			if (originalAgentDir) {
				setAgentDir(originalAgentDir);
			} else {
				setAgentDir(path.join(getConfigRootDir(), "agent"));
				delete process.env.PI_CODING_AGENT_DIR;
			}
			agentDir.removeSync();
		});

		// One loop over older screenshots must not keep eight resolved images in memory.
		it("are kept no more than the cache bound holds, counted with their images resolved", async () => {
			using dir = TempDir.createSync("@omp-cold-entries-");
			const cacheBytes = 16 * 1024 * 1024;
			const blobs = new BlobStore(getBlobsDir());
			const imageBytes = 3 * 1024 * 1024;
			const ids = Array.from({ length: 8 }, (_, index) => `u${index}`);
			const screenshots = ids.map((id, index): FixtureRecord => {
				const { ref } = blobs.putSync(Buffer.alloc(imageBytes, index + 1), { extension: "png" });
				return {
					type: "message",
					id,
					message: {
						role: "user",
						content: [
							{ type: "text", text: `${id} screenshot` },
							{ type: "image", data: ref, mimeType: "image/png" },
						],
						timestamp: 1,
					},
				};
			});
			const file = await writeTranscript(dir.path(), [
				...screenshots,
				{ type: "message", id: "keep", message: { role: "user", content: "keep", timestamp: 2 } },
				{ type: "compaction", id: "c1", summary: "summary", firstKeptEntryId: "keep", tokensBefore: 1000 },
			]);
			const manager = await open(file);
			try {
				expect(manager.coldStoreStats().coldEntries).toBe(8);
				const readAll = (): void => {
					for (const id of ids) {
						const content = contentOf(entry(manager, id));
						expect(Array.isArray(content) ? content.length : 0).toBe(2);
					}
				};
				readAll();
				const afterFirstPass = manager.coldStoreStats().materializations;
				readAll();
				// Each record holds a reference in the store but its whole image once read.
				const resolvedBytes = Math.ceil(imageBytes / 3) * 4;
				const fitting = Math.floor(cacheBytes / resolvedBytes);
				expect(manager.coldStoreStats().materializations - afterFirstPass).toBeGreaterThanOrEqual(
					ids.length - fitting,
				);
			} finally {
				await manager.close();
			}
		});

		// A record is frozen once read: the tier pass that restores its image later must not write into it.
		it("give an image only the blob tier holds once the tier has restored it, writing nothing into a read record", async () => {
			using dir = TempDir.createSync("@omp-cold-entries-");
			const bytes = Buffer.alloc(3000, 9);
			const hash = new Bun.SHA256().update(bytes).digest("hex");
			const ref = `blob:sha256:${hash}`;
			const tierRead = Promise.withResolvers<void>();
			const tier: SessionBlobTier = {
				store: () => {},
				sizes: async hashes => new Map(hashes.filter(name => name === hash).map(name => [name, bytes.length])),
				read: async (hashes, visit) => {
					for (const name of hashes) if (name === hash) await visit(name, bytes);
					tierRead.resolve();
				},
				repair: async () => 0,
				reference: async () => {},
				sweep: async () => ({ candidates: 0, deleted: 0, bytes: 0 }),
			};
			const store = ColdEntryStore.open(new BlobStore(dir.path(), tier));
			if (!store) throw new Error("the store did not open");
			const warn = vi.spyOn(logger, "warn");
			try {
				const cold: SessionEntry = {
					type: "message",
					id: "u1",
					parentId: null,
					timestamp: TIMESTAMP,
					message: {
						role: "user",
						content: [
							{ type: "text", text: "look" },
							{ type: "image", data: ref, mimeType: "image/png" },
						],
						timestamp: 1,
					},
				};
				expect(convertToColdEntry(cold, () => store, { imagesExternalized: true })).toBe(true);
				const image = (): string | undefined => {
					const message = messageOf(cold);
					if (message.role !== "user" || typeof message.content === "string") return undefined;
					return message.content.find((block): block is ImageContent => block.type === "image")?.data;
				};

				expect(image()).toBe(ref);
				await tierRead.promise;
				// One event-loop turn: what the pass does after the tier's read runs in microtasks.
				await Bun.sleep(0);
				expect(image()).toBe(bytes.toString("base64"));
				expect(store.materializations).toBe(2);
				expect(warn.mock.calls.map(call => call[0])).not.toContain(
					"Restoring the missing blobs of adopted session entries failed",
				);
			} finally {
				warn.mockRestore();
				store.close();
			}
		});
	});
});
