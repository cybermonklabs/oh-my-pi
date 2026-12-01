import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { listSessions } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	MemorySessionStorage,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import * as snapcompact from "@oh-my-pi/snapcompact";

class CountingMemorySessionStorage extends MemorySessionStorage {
	writeTextSyncCalls = 0;
	override writeTextSync(filePath: string, content: string): void {
		this.writeTextSyncCalls++;
		super.writeTextSync(filePath, content);
	}
}

/** Code points of 1 to 4 UTF-8 bytes, so comparison windows and stored chunks end inside characters. */
const WIDE_TEXT = "aé中😀";

/** `text` with its last "a" made a "b": a different text of the same UTF-8 length. */
function sameLengthOther(text: string): string {
	const index = text.lastIndexOf("a");
	return `${text.slice(0, index)}b${text.slice(index + 1)}`;
}

/** What a storage below does with its next atomic publish. */
interface PublishTwist {
	/** Publish a different body of the same length instead of the one given. */
	otherBody: boolean;
	/** Runs once the body is stored, before the publish returns; throwing loses its acknowledgement. */
	afterStore: () => void;
}

/** File storage whose next atomic publish a {@link PublishTwist} changes. */
class TwistedFileStorage extends FileSessionStorage {
	nextPublish: PublishTwist | undefined;

	override async writeLinesAtomic(
		filePath: string,
		lines: readonly string[],
		options?: WriteTextAtomicOptions,
	): Promise<void> {
		const twist = this.nextPublish;
		this.nextPublish = undefined;
		await super.writeLinesAtomic(filePath, twist?.otherBody ? [sameLengthOther(lines.join(""))] : lines, options);
		twist?.afterStore();
	}
}

/** Bytes per chunk {@link ChunkedMemoryStorage} serves: no multiple of a UTF-8 sequence's length. */
const STORED_CHUNK_BYTES = 65_537;

/** Memory storage serving its bytes in chunks (`readChunks`); a {@link PublishTwist} changes its next atomic publish. */
class ChunkedMemoryStorage extends MemorySessionStorage {
	nextPublish: PublishTwist | undefined;

	override async writeTextAtomic(filePath: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		const twist = this.nextPublish;
		this.nextPublish = undefined;
		await super.writeTextAtomic(filePath, twist?.otherBody ? sameLengthOther(content) : content, options);
		twist?.afterStore();
	}

	async *readChunks(filePath: string, fromByte = 0): AsyncGenerator<Uint8Array> {
		// Through `super`, past the spies a test sets on this storage's whole-text reads.
		const bytes = Buffer.from(super.readTextSync(filePath), "utf8").subarray(fromByte);
		for (let start = 0; start < bytes.byteLength; start += STORED_CHUNK_BYTES) {
			yield bytes.subarray(start, start + STORED_CHUNK_BYTES);
		}
	}
}

type TwistedStorage = TwistedFileStorage | ChunkedMemoryStorage;

/** A read-back of a publish that failed or was superseded, and the errors its caller reports. */
interface ReadBackCase {
	readBack: string;
	/** Runs once the publish stored its body. */
	afterStore: (session: SessionManager) => void;
	publish: (session: SessionManager) => Promise<void>;
	errors: { landed: string[]; other: string[] };
}

const loseAcknowledgement = (): never => {
	throw new Error("acknowledgement lost");
};

const READ_BACKS: ReadBackCase[] = [
	{
		readBack: "a rewrite whose acknowledgement is lost",
		afterStore: loseAcknowledgement,
		publish: session => session.rewriteEntries(),
		errors: { landed: ["acknowledgement lost"], other: ["acknowledgement lost"] },
	},
	{
		readBack: "a rewrite that a seal supersedes while it publishes",
		afterStore: session => session.seal(),
		publish: session => session.rewriteEntries(),
		errors: { landed: [], other: [] },
	},
	{
		readBack: "an authoritative repair whose acknowledgement is lost",
		afterStore: loseAcknowledgement,
		publish: session => session.recoverPersistenceFromCurrentState(),
		errors: {
			landed: [],
			other: [
				"Authoritative session persistence recovery was requested.",
				"acknowledgement lost",
				"Authoritative session repair did not match durable storage.",
			],
		},
	},
];

const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
const assistant = (text: string) => ({
	role: "assistant" as const,
	content: [{ type: "text" as const, text }],
	api: model.api,
	provider: model.provider,
	model: model.id,
	usage: {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop" as const,
	timestamp: 2,
});
const jsonl = (entries: object[]) => entries.map(e => `${JSON.stringify(e)}\n`).join("");
const ts = (s: number) => `2026-01-01T00:00:0${s}.000Z`;
const compaction = (id: string, parentId: string, summary: string, extra: object = {}) => ({
	type: "compaction",
	id,
	parentId,
	timestamp: ts(2),
	summary,
	firstKeptEntryId: parentId,
	tokensBefore: 1000,
	...extra,
});

function memorySession() {
	const storage = new CountingMemorySessionStorage();
	const session = SessionManager.create("/work", "/sessions", storage);
	const rootId = session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
	session.appendMessage(assistant("hi"));
	return { storage, session, rootId };
}

describe("large session memory guards", () => {
	let tempDir: string | undefined;
	afterEach(() => {
		if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
		tempDir = undefined;
	});

	it("does not rewrite an already-current session during sync flush", () => {
		const { storage, session } = memorySession();
		storage.writeTextSyncCalls = 0;
		session.flushSync();
		expect(storage.writeTextSyncCalls).toBe(0);
	});

	it("elides superseded compactions only in the forward transcript", async () => {
		const { storage, session, rootId } = memorySession();
		const firstSummary = `first-${"x".repeat(4096)}`;
		const secondSummary = `second-${"y".repeat(4096)}`;
		const archivedFrame = btoa("archived frame");
		const replacementHistory = [
			{ type: "message", role: "user", content: [{ type: "input_text", text: "Preserved user" }] },
		];
		const firstPreserve = {
			openaiRemoteCompaction: { provider: "openai", replacementHistory },
			[snapcompact.PRESERVE_KEY]: {
				frames: [{ data: archivedFrame, mimeType: "image/png", cols: 10, rows: 10, chars: 14 }],
				totalChars: 14,
				truncatedChars: 0,
				textHead: "archived",
				textTail: "frame",
			},
		};
		const firstId = session.appendCompaction(firstSummary, undefined, rootId, 1000, { preserveData: firstPreserve });
		const rewindId = session.appendMessage({ role: "user", content: "between compactions", timestamp: 3 });
		session.appendCompaction(secondSummary, undefined, rewindId, 2000);
		await session.flush();

		expect(session.getEntry(firstId)).toMatchObject({ summary: firstSummary, preserveData: firstPreserve });
		const superseded = session
			.buildSessionContext({ transcript: true })
			.messages.find(m => m.role === "compactionSummary");
		if (superseded?.role !== "compactionSummary") throw new Error("Expected superseded transcript compaction");
		expect(superseded.summary).toContain("Superseded compaction");
		expect((superseded.blocks ?? []).some(block => block.type === "image")).toBeFalse();

		session.branch(rewindId);
		const rewound = session.buildSessionContext().messages[0];
		if (rewound?.role !== "compactionSummary") throw new Error("Expected rewound compaction summary");
		expect(rewound.summary).toBe(firstSummary);
		expect(rewound.providerPayload).toEqual({
			type: "openaiResponsesHistory",
			provider: "openai",
			items: replacementHistory,
		});
		expect(rewound.blocks?.find(block => block.type === "image")).toMatchObject({ data: archivedFrame });

		const persisted = await storage.readText(session.getSessionFile()!);
		for (const s of [firstSummary, archivedFrame, secondSummary]) expect(persisted).toContain(s);
	});

	it("preserves sibling-branch compactions when a newer compaction lands on another branch", () => {
		const { session, rootId } = memorySession();
		const summaryA = `branch-a-${"x".repeat(1024)}`;
		const preserveA = { openaiRemoteCompaction: { provider: "anthropic", replacementHistory: [] } };
		const idA = session.appendCompaction(summaryA, undefined, rootId, 1000, { preserveData: preserveA });
		session.branch(rootId);
		session.appendMessage(assistant("branch B reply"));
		const summaryB = `branch-b-${"y".repeat(1024)}`;
		session.appendCompaction(summaryB, undefined, rootId, 1000);

		expect(session.getEntry(idA)).toMatchObject({ summary: summaryA, preserveData: preserveA });
		expect(session.getEntries().filter(e => e.type === "compaction" && e.summary === summaryB)).toHaveLength(1);
	});

	it("streams large session files without discarding historical or sibling-branch compactions", async () => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-large-session-"));
		const file = path.join(tempDir, "large.jsonl");
		const summaries = {
			ca: "branch-a",
			cb1: `old-${"x".repeat(5 * 1024 * 1024)}`,
			cb2: `latest-${"y".repeat(5 * 1024 * 1024)}`,
		};
		const preserveA = { openaiRemoteCompaction: { provider: "anthropic", replacementHistory: [] } };
		fs.writeFileSync(
			file,
			jsonl([
				{ type: "session", version: 3, id: "sess", timestamp: ts(0), cwd: tempDir },
				{
					type: "message",
					id: "u1",
					parentId: null,
					timestamp: ts(1),
					message: { role: "user", content: "hi", timestamp: 1 },
				},
				compaction("ca", "u1", summaries.ca, { preserveData: preserveA }),
				compaction("cb1", "u1", summaries.cb1, { preserveData: { stale: true } }),
				{ type: "message", id: "a1", parentId: "cb1", timestamp: ts(3), message: assistant("hello") },
				compaction("cb2", "a1", summaries.cb2),
			]),
		);

		const compactions = (await loadEntriesFromFile(file)).filter(e => e.type === "compaction");
		expect(
			compactions.map(c => [c.id, c.summary === summaries[c.id as keyof typeof summaries], c.preserveData]),
		).toEqual([
			["ca", true, preserveA],
			["cb1", true, { stale: true }],
			["cb2", true, undefined],
		]);
	});

	it("uses developer prefix text when a fork has no early user message", async () => {
		const storage = new MemorySessionStorage();
		storage.writeTextSync(
			"/sessions/project/fork.jsonl",
			jsonl([
				{ type: "session", version: 3, id: "fork", timestamp: ts(0), cwd: "/work" },
				{
					type: "message",
					id: "d1",
					parentId: null,
					timestamp: ts(1),
					message: { role: "developer", content: "Plan fork context", timestamp: 1 },
				},
			]),
		);
		const sessions = await listSessions("/sessions/project", storage);
		expect(sessions.map(s => s.firstMessage)).toEqual(["Plan fork context"]);
	});

	const storages = [
		{
			storageName: "file storage",
			open: (): { storage: TwistedStorage; cwd: string; sessionDir: string } => {
				tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-large-session-"));
				return { storage: new TwistedFileStorage(), cwd: tempDir, sessionDir: path.join(tempDir, "sessions") };
			},
		},
		{
			storageName: "a storage that serves chunks",
			open: (): { storage: TwistedStorage; cwd: string; sessionDir: string } => ({
				storage: new ChunkedMemoryStorage(),
				cwd: "/work",
				sessionDir: "/sessions",
			}),
		},
	];
	const readBackCases = storages.flatMap(({ storageName, open }) =>
		READ_BACKS.flatMap(({ readBack, afterStore, publish, errors }) => [
			{
				storageName,
				open,
				readBack,
				afterStore,
				publish,
				otherBody: false,
				verdict: "records the body that landed",
				errors: errors.landed,
			},
			{
				storageName,
				open,
				readBack,
				afterStore,
				publish,
				otherBody: true,
				verdict: "rejects a different body of the same length",
				errors: errors.other,
			},
		]),
	);

	it.each(readBackCases)(
		"reads $storageName back in pieces after $readBack, and $verdict",
		async ({ open, afterStore, publish, otherBody, errors }) => {
			const { storage, cwd, sessionDir } = open();
			const session = SessionManager.create(cwd, sessionDir, storage);
			// About 3.6 MB in four messages, each under the length past which persistence truncates a string. With
			// no assistant message the session stays in memory, so the publish below writes all of it.
			for (let turn = 0; turn < 4; turn++) {
				session.appendMessage({ role: "user", content: WIDE_TEXT.repeat(90_000), timestamp: 1 });
			}
			const file = session.getSessionFile()!;
			storage.nextPublish = { otherBody, afterStore: () => afterStore(session) };
			const wholeReads = [spyOn(storage, "readText"), spyOn(storage, "readTextSync")];

			// An indeterminate repair reports the operation's error and each recovery error.
			const reported = await publish(session).then(
				(): string[] => [],
				(error: Error) => {
					const causes: Error[] = error instanceof AggregateError ? error.errors : [error];
					return causes.map(cause => cause.message);
				},
			);

			const storedBytes = storage.statSync(file).size;
			expect({
				errors: reported,
				recorded: session.captureState().expectedDiskSize,
				wholeReads: wholeReads.reduce((total, spy) => total + spy.mock.calls.length, 0),
			}).toEqual({ errors, recorded: otherBody ? null : storedBytes, wholeReads: 0 });
			expect(storedBytes).toBeGreaterThan(3_500_000);
		},
	);
});
