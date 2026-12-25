import { describe, expect, it, vi } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ImageContent, UserMessage } from "@oh-my-pi/pi-ai";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { ArtifactManager } from "@oh-my-pi/pi-coding-agent/session/artifacts";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { spillUrl } from "@oh-my-pi/pi-utils";
import { assistantMessage, useSessionHarness, userMessage } from "./helpers/agent-session-8";

const harness = useSessionHarness();

const IMAGE: ImageContent = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };

/** The kept and the cut entries of {@link sessionCitingSpill}. */
interface CopyEntries {
	/** The assistant message citing the spill: a fork at an entry keeps it. */
	cited: string;
	/** The user request after it: a branch before it keeps everything before it. */
	request: string;
}

/** A branch before a user request and a fork at an entry, the copies `#branchIntoNewSession` makes. */
const COPIES: [string, (session: AgentSession, entries: CopyEntries) => Promise<unknown>][] = [
	["a branch before a user request", (session, { request }) => session.branch(request)],
	["a fork at an entry", (session, { cited }) => session.fork(cited)],
];

/** A persisted session whose kept history cites a spill, then a request and its answer, which either copy cuts. */
async function sessionCitingSpill() {
	const sessionManager = SessionManager.create(harness.cwd, path.join(harness.cwd, "sessions"));
	const { session } = harness.create({ sessionManager });
	sessionManager.appendMessage(userMessage("run it"));
	await sessionManager.flush();
	const spillId = await sessionManager.saveArtifact("kept tool output");
	if (spillId === undefined) throw new Error("Expected a persisted spill");
	const cited = sessionManager.appendMessage(assistantMessage(`Full output: ${spillUrl(spillId)}`));
	const request = sessionManager.appendMessage(userMessage("what did that print?"));
	sessionManager.appendMessage(assistantMessage("It printed the kept output."));
	session.agent.replaceMessages(sessionManager.buildSessionContext().messages);
	await sessionManager.flush();
	const entries: CopyEntries = { cited, request };
	return { session, sessionManager, spillId, entries };
}

/** Read `url` as the session's own tools do: through the router, at the session's `local://` root. */
function readLocal(sessionManager: SessionManager, url: string): Promise<unknown> {
	return InternalUrlRouter.instance()
		.resolve(url, {
			localProtocolOptions: {
				getArtifactsDir: () => sessionManager.getArtifactsDir(),
				getSessionId: () => sessionManager.getSessionId(),
			},
		})
		.then(
			resource => resource.content,
			(error: unknown) => String(error),
		);
}

interface ArtifactCopyHold {
	release(): void;
}

/**
 * Holds the copy of the session's artifact directory until a `local://` read waits for it, recording in `order` when
 * one does ("wait") and when the copy ends ("copied"). `release()` ends the hold too, for a read that does not wait
 * (1dd2b0cb has no `ArtifactManager.copySettled`).
 */
function holdArtifactCopy(manager: SessionManager, order: string[]): ArtifactCopyHold {
	const hold = Promise.withResolvers<void>();
	const cp = fs.promises.cp;
	vi.spyOn(fs.promises, "cp").mockImplementation(async (...args: Parameters<typeof cp>) => {
		await hold.promise;
		await cp.apply(fs.promises, args);
		order.push("copied");
	});
	// Only the copy's destination counts: the transition itself waits for any copy into the session it leaves.
	const source = path.resolve(manager.getArtifactsDir() ?? "");
	if (typeof ArtifactManager.copySettled === "function") {
		const copySettled = ArtifactManager.copySettled.bind(ArtifactManager);
		vi.spyOn(ArtifactManager, "copySettled").mockImplementation(dir => {
			const target = path.resolve(dir);
			if (target !== source && target === path.resolve(manager.getArtifactsDir() ?? "")) {
				order.push("wait");
				hold.resolve();
			}
			return copySettled(dir);
		});
	}
	return { release: () => hold.resolve() };
}

describe("AgentSession branching", () => {
	it.each([
		["a persisted session", false],
		["--no-session mode", true],
	])("branches from the middle and the start of a conversation in %s", async (_case, inMemory) => {
		const sessionManager = inMemory
			? undefined
			: SessionManager.create(harness.cwd, path.join(harness.cwd, "sessions"));
		const { session } = harness.create({ mock: { handler: { content: ["ok"] } }, sessionManager });
		await session.prompt("Say one", { images: [IMAGE] });
		for (const text of ["Say two", "Say three"]) await session.prompt(text);
		const userMessages = session.getUserMessagesForBranching();
		expect(userMessages.map(message => message.text)).toEqual(["Say one", "Say two", "Say three"]);

		expect((await session.branch(userMessages[1].entryId)).selectedText).toBe("Say two");
		expect(session.messages.map(message => message.role)).toEqual(["user", "assistant"]);

		expect(await session.branch(userMessages[0].entryId)).toEqual({
			selectedText: "Say one",
			selectedImages: [IMAGE],
			cancelled: false,
		});
		expect(session.messages).toHaveLength(0);
		if (inMemory) expect(session.sessionFile).toBeUndefined();
		else expect(fs.existsSync(session.sessionFile!)).toBe(true);
	});

	it.each([
		["a mid-conversation prompt", 1],
		["the first prompt", 0],
	])("branching before %s keeps the source session's prompt-cache affinity", async (_case, index) => {
		const { session, sessionManager } = harness.create();
		const first = sessionManager.appendMessage(userMessage("one"));
		sessionManager.appendMessage(assistantMessage("ok"));
		const second = sessionManager.appendMessage(userMessage("two"));
		sessionManager.appendMessage(assistantMessage("ok"));
		const sourceId = sessionManager.getSessionId();
		expect(session.agent.promptCacheKey).toBeUndefined();

		await session.branch([first, second][index]);

		expect(sessionManager.getSessionId()).not.toBe(sourceId);
		expect(session.agent.sessionId).toBe(sessionManager.getSessionId());
		expect(session.agent.promptCacheKey).toBe(sourceId);
		// Changing the request shape makes the inherited affinity useless; it falls back to the session id.
		session.setThinkingLevel(ThinkingLevel.High);
		expect(session.agent.promptCacheKey).toBeUndefined();
	});

	it("preserves an explicit title when branching before the first prompt", async () => {
		const { session, sessionManager } = harness.create();
		const entryId = sessionManager.appendMessage(userMessage("hello"));
		await sessionManager.setSessionName("new-ds", "user");

		await session.branch(entryId);

		expect(sessionManager.getSessionName()).toBe("new-ds");
		expect(sessionManager.titleSource).toBe("user");
		expect(await sessionManager.setSessionName("automatic", "auto")).toBe(false);
		expect(sessionManager.getSessionName()).toBe("new-ds");
	});

	const second: ImageContent = { type: "image", data: "Qg==", mimeType: "image/jpeg" };
	it.each<[string, UserMessage["content"], string, ImageContent[] | undefined]>([
		[
			"keeps multi-image order so positional markers stay aligned",
			[{ type: "text", text: "compare [Image #1, 1x1] with [Image #2, 2x2]" }, IMAGE, second],
			"compare [Image #1, 1x1] with [Image #2, 2x2]",
			[IMAGE, second],
		],
		["leaves editorImages unset for a prompt without images", "plain text turn", "plain text turn", undefined],
	])("navigating the tree to a user prompt %s", async (_case, content, editorText, editorImages) => {
		const { session, sessionManager } = harness.create();
		const entryId = sessionManager.appendMessage(userMessage(content));
		sessionManager.appendMessage(assistantMessage("ok"));

		const result = await session.navigateTree(entryId);

		expect(result.editorText).toBe(editorText);
		expect(result.editorImages).toEqual(editorImages);
	});

	it("rewinds past a user prompt that is the current leaf", async () => {
		// A turn aborted before any assistant reply leaves the user prompt as
		// the leaf; rewinding to it must still move the leaf to its parent and
		// hand the prompt back, not report a no-op.
		const { session, sessionManager } = harness.create();
		sessionManager.appendMessage(userMessage("first"));
		const parentId = sessionManager.appendMessage(assistantMessage("reply"));
		const leafId = sessionManager.appendMessage(userMessage("aborted prompt"));

		expect(await session.navigateTree(leafId)).toMatchObject({ editorText: "aborted prompt", cancelled: false });
		expect(sessionManager.getLeafId()).toBe(parentId);
	});

	it.each(COPIES)(
		"%s returns at once, and a kept local:// link read right after waits for the copy and reads the cited spill",
		async (_case, copy) => {
			const order: string[] = [];
			const { session, sessionManager, spillId, entries } = await sessionCitingSpill();
			const hold = holdArtifactCopy(sessionManager, order);
			try {
				await copy(session, entries);
				order.push("returned");
				const read = await readLocal(sessionManager, spillUrl(spillId));
				order.push("read");

				expect(read).toBe("kept tool output");
				expect(order).toEqual(["returned", "wait", "copied", "read"]);
			} finally {
				hold.release();
			}
		},
	);
});
