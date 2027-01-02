import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { makeAssistantMessage } from "../session-manager/helpers";

/** A real foveated archive with high-quality edges, a denser middle, and dimmed tool output. */
export async function compactedArchive(): Promise<snapcompact.Archive> {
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

export async function writeClearedSnapcompactSession(cwd: string) {
	const archive = await compactedArchive();
	const sessionDir = path.join(cwd, "sessions");
	let compactionId: string;
	let sessionFile: string | undefined;
	const writer = SessionManager.create(cwd, sessionDir);
	try {
		const kept = writer.appendMessage({ role: "user", content: "before clear", timestamp: 1 });
		writer.appendMessage(makeAssistantMessage());
		compactionId = writer.appendCompaction("Archive summary", undefined, kept, 1000, {
			method: "snapcompact",
			preserveData: { [snapcompact.PRESERVE_KEY]: structuredClone(archive) },
		});
		writer.appendResetBoundary();
		writer.appendMessage({ role: "user", content: "after clear", timestamp: 2 });
		await writer.ensureOnDisk();
		sessionFile = writer.getSessionFile();
	} finally {
		await writer.close();
	}
	if (!sessionFile) throw new Error("Expected a persisted session file");
	const hashes = Array.from(
		(await Bun.file(sessionFile).text()).matchAll(/blob:sha256:([0-9a-f]{64})/g),
		match => match[1]!,
	);
	return { archive, compactionId, hashes, sessionDir, sessionFile };
}
