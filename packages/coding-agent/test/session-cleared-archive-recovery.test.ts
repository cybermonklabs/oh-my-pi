import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { __saveDirsForTests, getBlobsDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { type Archive, PRESERVE_KEY } from "@oh-my-pi/snapcompact";
import { compactedArchive } from "./helpers/snapcompact-frames";
import { createTestSession, disposeTestSessions } from "./helpers/t-agent-session-7";
import { makeAssistantMessage } from "./session-manager/helpers";

async function writeClearedSession(dir: TempDir, archive: Archive) {
	const sessionDir = dir.join("sessions");
	const writer = SessionManager.create(dir.path(), sessionDir);
	try {
		const kept = writer.appendMessage({ role: "user", content: "before compaction", timestamp: 1 });
		writer.appendMessage(makeAssistantMessage());
		writer.appendCompaction("Archive summary", undefined, kept, 1000, {
			method: "snapcompact",
			preserveData: { [PRESERVE_KEY]: structuredClone(archive) },
		});
		const entryId = writer.appendMessage({ role: "user", content: "before clear", timestamp: 2 });
		writer.appendResetBoundary();
		writer.appendMessage({ role: "user", content: "after clear", timestamp: 3 });
		await writer.ensureOnDisk();
		const sessionFile = writer.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		return { entryId, sessionDir, sessionFile };
	} finally {
		await writer.close();
	}
}

function archiveImagePayloads(messages: readonly AgentMessage[]): string[] {
	const summary = messages.find(message => message.role === "compactionSummary");
	return summary?.blocks?.filter(block => block.type === "image").map(block => block.data) ?? [];
}

async function checkClearedArchiveFrames(
	readImages: (manager: SessionManager, entryId: string) => string[] | Promise<string[]>,
): Promise<void> {
	await using dir = await TempDir.create("omp-cleared-archive-");
	await using cleanup = new AsyncDisposableStack();
	cleanup.defer(__saveDirsForTests());
	setAgentDir(dir.join("writer"));
	const archive = await compactedArchive();
	const { entryId, sessionDir, sessionFile } = await writeClearedSession(dir, archive);
	expect((await Bun.file(sessionFile).text()).match(/blob:sha256:[0-9a-f]{64}/g)).toHaveLength(8);

	setAgentDir(dir.join("reader"));
	const blobsDir = getBlobsDir();
	await fs.mkdir(blobsDir, { recursive: true });
	expect(await fs.readdir(blobsDir)).toEqual([]);
	const manager = await SessionManager.open(sessionFile, sessionDir, undefined, { suppressBreadcrumb: true });
	cleanup.defer(() => manager.close());
	expect(await fs.readdir(blobsDir)).toEqual([]);

	const images = await readImages(manager, entryId);
	expect(images.length).toBe(9);
	expect(images).toEqual(archive.frames.map(frame => frame.data));
}

it.each(["branch", "fork"] as const)("restores cleared archive frames after %s at an entry", async operation => {
	await checkClearedArchiveFrames(async (manager, entryId) => {
		const { session } = createTestSession({ sessionManager: manager });
		try {
			if (operation === "branch") {
				expect((await session.branch(entryId)).cancelled).toBe(false);
			} else {
				expect(await session.fork(entryId)).toBe(true);
			}
			return archiveImagePayloads(session.messages);
		} finally {
			await disposeTestSessions();
		}
	});
});
