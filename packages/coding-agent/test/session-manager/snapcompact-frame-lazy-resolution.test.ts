import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as blobStore from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { __saveDirsForTests, getBlobsDir, setAgentDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { createTestSession, disposeTestSessions, sonnet } from "../helpers/t-agent-session-7";
import { makeAssistantMessage } from "./helpers";

const frameData = (index: number) => Buffer.alloc(600_000, index + 1).toString("base64");

function makeArchive(legacy: boolean, count: number): snapcompact.Archive {
	return {
		frames: Array.from({ length: count }, (_unused, index) => ({
			data: frameData(index),
			mimeType: "image/png",
			cols: 196,
			rows: 71,
			chars: 13_916,
			...(legacy ? {} : { font: "8x13" as const, variant: "bw" as const }),
		})),
		totalChars: 13_916,
		truncatedChars: legacy ? 1_500_000 : 0,
		textHead: "head",
		textTail: "tail",
	};
}

/** A real foveated archive: high-quality edge frames around a denser middle, with dimmed tool output. */
async function compactedArchive(): Promise<snapcompact.Archive> {
	const result = await snapcompact.compact(
		{
			firstKeptEntryId: "kept",
			messagesToSummarize: [
				{ role: "user", content: `Head. ${"Important fact number one. ".repeat(400)}`, timestamp: 0 },
				{
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "bash",
					content: [{ type: "text", text: "FAIL the suite. ".repeat(600) }],
					isError: false,
					timestamp: 0,
				},
				{ role: "user", content: `${"Later fact number two. ".repeat(110)}Tail.`, timestamp: 0 },
			],
			turnPrefixMessages: [],
			tokensBefore: 1000,
			previousSummary: undefined,
			previousPreserveData: undefined,
			fileOps: snapcompact.createFileOps(),
		},
		{ model: { api: "anthropic-messages" }, frameSize: 320, maxFrames: 9 },
	);
	const archive = snapcompact.getPreservedArchive(result.preserveData);
	if (!archive) throw new Error("Expected a snapcompact archive");
	return archive;
}

function imageDataIn(value: unknown, found: string[] = []): string[] {
	if (Array.isArray(value)) for (const item of value) imageDataIn(item, found);
	else if (value && typeof value === "object") {
		if ("type" in value && value.type === "image" && "data" in value && typeof value.data === "string") {
			found.push(value.data);
		} else for (const key in value) imageDataIn((value as Record<string, unknown>)[key], found);
	}
	return found;
}

describe("lazy snapcompact frame resolution", () => {
	let tempDir: string;
	let restoreDirs: (() => void) | undefined;

	beforeEach(() => {
		restoreDirs = __saveDirsForTests();
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-lazy-frames-"));
		setAgentDir(path.join(tempDir, "agent"));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		restoreDirs?.();
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	/** Persists a session with one archived compaction, optionally mutates the file, then resumes it. */
	async function resume(archive: snapcompact.Archive, beforeOpen?: (sessionFile: string) => void) {
		const sessionDir = path.join(tempDir, "sessions");
		const session = SessionManager.create(tempDir, sessionDir);
		const anchor = session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		const compactionId = session.appendCompaction("summary", undefined, anchor, 1000, {
			preserveData: { [snapcompact.PRESERVE_KEY]: archive },
		});
		await session.flush();
		await session.close();
		const sessionFile = session.getSessionFile()!;
		beforeOpen?.(sessionFile);
		const asyncRead = vi.spyOn(blobStore.BlobStore.prototype, "get");
		const syncRead = vi.spyOn(blobStore.BlobStore.prototype, "getSync");
		const resumed = await SessionManager.open(sessionFile, sessionDir, undefined, { suppressBreadcrumb: true });
		const entry = resumed.getEntry(compactionId);
		const frames =
			entry?.type === "compaction" ? snapcompact.getPreservedArchive(entry.preserveData)?.frames : undefined;
		const messages = resumed.buildSessionContext().messages;
		const images = imageDataIn(messages);
		await resumed.close();
		return { frames: frames ?? [], messages, images, asyncRead, syncRead };
	}

	it("leaves frame blobs unread on resume and reads only the newest frames within budget", async () => {
		const { frames, images, asyncRead, syncRead } = await resume(makeArchive(false, 10));
		expect(asyncRead).not.toHaveBeenCalled();
		expect(frames.every(frame => frame.data.startsWith("blob:sha256:"))).toBe(true);
		expect(new Set(images)).toEqual(new Set([3, 4, 5, 6, 7, 8, 9].map(frameData)));
		expect(syncRead).toHaveBeenCalledTimes(7);
	});

	it("prices blob-backed legacy frames by payload bytes for the crash guard", async () => {
		const { frames, images, syncRead } = await resume(makeArchive(true, 10));
		expect(frames[0]?.data).toStartWith("blob:sha256:");
		expect(images).toEqual([]);
		expect(syncRead).not.toHaveBeenCalled();
	});

	it("drops a missing frame blob instead of sending its reference", async () => {
		const { frames, images } = await resume(makeArchive(false, 1), file => {
			const hash = fs.readFileSync(file, "utf8").match(/blob:sha256:([0-9a-f]{64})/)![1];
			fs.rmSync(path.join(getBlobsDir(), hash), { force: true });
		});
		expect(frames[0]?.data).toStartWith("blob:sha256:");
		expect(images).toEqual([]);
	});

	it("draws missing frame blobs again from the archive text under the same references", async () => {
		const archive = await compactedArchive();
		expect(new Set(archive.frames.map(frame => frame.cols)).size).toBe(2);
		const frames = archive.frames.map(frame => frame.data);
		let refs: string[] = [];
		const restored = await resume(structuredClone(archive), sessionFile => {
			// Persistence externalizes the larger frames; keep the exact refs the session wrote.
			refs = [...fs.readFileSync(sessionFile, "utf8").matchAll(/blob:sha256:[0-9a-f]{64}/g)].map(match => match[0]);
			expect(refs.length).toBeGreaterThan(1);
			fs.rmSync(getBlobsDir(), { recursive: true, force: true });
		});
		const resumedRefs = restored.frames.map(frame => frame.data).filter(data => data.startsWith("blob:sha256:"));
		expect(resumedRefs).toEqual(refs);
		expect(new Set(restored.images)).toEqual(new Set(frames));
		expect(JSON.stringify(restored.messages)).not.toContain("unavailable here");
	});

	it("draws missing frame blobs again when a cold patch record lies between the compaction and the leaf", async () => {
		const archive = await compactedArchive();
		const cwd = tempDir;
		const sessionDir = path.join(cwd, "sessions");
		const session = SessionManager.create(cwd, sessionDir);
		session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		const kept = session.appendMessage({ role: "user", content: "kept", timestamp: 3 });
		// The compaction keeps `kept` on, so the session has a cut and a patch record past it goes cold.
		const compactionId = session.appendCompaction("summary", undefined, kept, 1000, {
			preserveData: { [snapcompact.PRESERVE_KEY]: structuredClone(archive) },
		});
		// A patch of the compaction appended at the leaf, too large for the record to stay whole.
		const warning = "The context is still above the window after compaction. ".repeat(8);
		await session.patchEntries([{ entryId: compactionId, entry: { warning } }]);
		session.appendMessage({ role: "user", content: "after", timestamp: 4 });
		await session.flush();
		const sessionFile = session.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		await session.close();
		const hashes = [...(await Bun.file(sessionFile).text()).matchAll(/blob:sha256:([0-9a-f]{64})/g)].map(
			match => match[1] ?? "",
		);
		expect(hashes.length).toBeGreaterThan(1);
		fs.rmSync(getBlobsDir(), { recursive: true, force: true });

		const resumed = await SessionManager.open(sessionFile, sessionDir, undefined, { suppressBreadcrumb: true });
		// The lookup of the compaction read no cold body back.
		expect(resumed.coldStoreStats().materializations).toBe(0);
		const patch = resumed.getEntries().find(entry => entry.type === "custom" && entry.customType === "entry_patch");
		expect(patch !== undefined && isColdEntry(patch)).toBe(true);
		for (const hash of hashes) expect(await Bun.file(path.join(getBlobsDir(), hash)).exists()).toBe(true);
		expect(resumed.coldStoreStats().materializations).toBe(0);
		await resumed.close();
	});

	it("redraws cleared archive frames when a resumed session navigates back to them", async () => {
		const archive = await compactedArchive();
		const sessionDir = path.join(tempDir, "sessions");
		const writer = SessionManager.create(tempDir, sessionDir);
		const kept = writer.appendMessage({ role: "user", content: "before clear", timestamp: 1 });
		writer.appendMessage(makeAssistantMessage());
		const compactionId = writer.appendCompaction("Archive summary", undefined, kept, 1000, {
			preserveData: { [snapcompact.PRESERVE_KEY]: structuredClone(archive) },
		});
		writer.appendResetBoundary();
		writer.appendMessage({ role: "user", content: "after clear", timestamp: 2 });
		await writer.ensureOnDisk();
		const sessionFile = writer.getSessionFile();
		await writer.close();
		if (!sessionFile) throw new Error("Expected a persisted session file");

		const hashes = Array.from(
			(await Bun.file(sessionFile).text()).matchAll(/blob:sha256:([0-9a-f]{64})/g),
			match => match[1] ?? "",
		);
		expect(hashes.length).toBeGreaterThan(1);
		setAgentDir(path.join(tempDir, "other-agent"));
		const blobs = new blobStore.BlobStore(getBlobsDir());
		const resumed = await SessionManager.open(sessionFile, sessionDir, undefined, { suppressBreadcrumb: true });
		try {
			const model = sonnet();
			const messages = resumed.buildSessionContext({ model }).messages;
			expect(messages).toMatchObject([{ role: "user", content: "after clear" }]);
			const compaction = resumed.getEntry(compactionId);
			expect(compaction !== undefined && isColdEntry(compaction)).toBe(true);
			expect(resumed.coldStoreStats().materializations).toBe(0);
			for (const hash of hashes) expect(await blobs.has(hash)).toBe(false);

			const { session } = createTestSession({ model, sessionManager: resumed, messages });
			expect((await session.navigateTree(compactionId)).cancelled).toBe(false);
			expect(new Set(imageDataIn(session.messages))).toEqual(new Set(archive.frames.map(frame => frame.data)));
			for (const hash of hashes) expect(await blobs.has(hash)).toBe(true);
		} finally {
			await disposeTestSessions();
			await resumed.close();
		}
	});
});
