/**
 * The caches that hold a session's branch by identity keep what they read across requests of a compacted session
 * resumed from its file, and still see what changes between them. `AppendOnlySystemPrompt` and `AppendOnlyResponses`
 * read their records once and then only what a turn adds. `SessionMaintenance` keeps a compaction summary's archive
 * miss across a turn, and looks again once a patch gives that compaction an archive in place: the patch changes the
 * entries' body revision while the branch view it searched keeps its identity.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage, Context, Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AppendOnlyResponses } from "@oh-my-pi/pi-coding-agent/session/append-only-responses";
import {
	AppendOnlySystemPrompt,
	SYSTEM_PROMPT_CUSTOM_TYPE,
	systemPromptDigest,
} from "@oh-my-pi/pi-coding-agent/session/append-only-system-prompt";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { promptCacheModelKey } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { useAgentDir } from "../helpers/settings-test-state";
import * as harness from "../helpers/t-agent-session-7";

const BODY = "x".repeat(4096);
/** A key no request of these tests names: its records are read only by a cache's scan. */
const PROBE_MODEL_KEY = "probe/another-model";
const EXTENSION_FACT = "deployment is paused";
const EXTENSION_SUMMARY = `Earlier work, summarized by an extension: ${EXTENSION_FACT}.`;
const ARCHIVE_TEXT = "archive-only marker: deployment window confirmed";
const REASONING = "archive reasoning to remove";
const REPLACEMENT_TEXT = "replacement marker: deployment window moved";

function bundled(provider: "anthropic" | "openai", modelId: string): Model {
	const found = getBundledModel(provider, modelId);
	if (!found) throw new Error(`Expected bundled ${provider}/${modelId}`);
	return found;
}

const model = bundled("anthropic", "claude-sonnet-4-5");
const gpt = bundled("openai", "gpt-5.4");
/** A Claude reader of text only: it reads an archive's text without its reasoning, in place of the summary. */
const claude: Model = { ...bundled("anthropic", "claude-opus-5-5"), input: ["text"] };
/** A Claude reader of frames: it decides whether an archive replays reasoning before it reads one. */
const claudeFrames = bundled("anthropic", "claude-opus-5-5");

/** A text-only archive whose kept source holds `marker` and reasoning, as `preserveData`. */
function textArchive(marker: string): Record<string, unknown> {
	const text = `¶think: ${REASONING}\n¶ai: ${marker}`;
	const archive: snapcompact.Archive = {
		frames: [],
		totalChars: text.length,
		truncatedChars: 0,
		text,
		textHead: text,
	};
	return { [snapcompact.PRESERVE_KEY]: archive };
}

function user(text: string) {
	return { role: "user" as const, content: text, timestamp: 1 };
}

function assistant(text: string): AssistantMessage {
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
	};
}

/**
 * Counts the reads of `entry`'s `data` from now on. Only a scan that reads the entry again reads it: the requests of
 * these tests name another model key than the probe's, so no answer reads its record.
 */
function countDataReads(entry: SessionEntry | undefined): { reads: number } {
	if (entry?.type !== "custom") throw new Error("Expected the probe's custom entry");
	const data = entry.data;
	const counter = { reads: 0 };
	Object.defineProperty(entry, "data", {
		configurable: true,
		enumerable: true,
		get() {
			counter.reads++;
			return data;
		},
	});
	return counter;
}

describe("the branch caches of a compacted session resumed from its file", () => {
	let cleanup: AsyncDisposableStack;

	beforeEach(() => {
		cleanup = new AsyncDisposableStack();
		useAgentDir(cleanup, harness.harnessDir().join("agent"));
	});

	afterEach(async () => {
		try {
			vi.restoreAllMocks();
			await harness.disposeTestSessions();
		} finally {
			await cleanup.disposeAsync();
		}
	});

	/** A session with turns before and after a compaction `summary`, written, closed, and opened again from its file. */
	async function resumedCompacted(
		summary = `summary ${BODY}`,
	): Promise<{ manager: SessionManager; compaction: string }> {
		const dir = harness.harnessDir();
		const live = SessionManager.create(dir.join("project"), dir.join("sessions"), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		live.appendMessage(user(`u1 ${BODY}`));
		live.appendMessage(assistant(`a1 ${BODY}`));
		const keep = live.appendMessage(user("keep"));
		const compaction = live.appendCompaction(summary, undefined, keep, 1000);
		live.appendMessage(assistant(`a2 ${BODY}`));
		live.appendMessage(user(`u3 ${BODY}`));
		live.appendMessage(assistant(`a3 ${BODY}`));
		await live.flush();
		const file = live.getSessionFile();
		if (!file) throw new Error("Expected a persisted session");
		await live.close();
		const manager = await SessionManager.open(file, undefined, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		harness.onDispose(() => manager.close());
		return { manager, compaction };
	}

	it("keeps AppendOnlySystemPrompt's scan across two requests, and reads the record a turn between them adds", async () => {
		const { manager, compaction } = await resumedCompacted();
		const blocks = [`another model's prompt ${"p".repeat(64)}`];
		const probeId = manager.appendCustomEntry(SYSTEM_PROMPT_CUSTOM_TYPE, {
			modelKey: PROBE_MODEL_KEY,
			digest: systemPromptDigest(blocks),
			blocks,
		});
		await manager.flush();
		const probe = countDataReads(manager.getEntry(probeId));
		expect(promptCacheModelKey(model, undefined)).not.toBe(PROBE_MODEL_KEY);
		const prompt = new AppendOnlySystemPrompt(manager);
		const request = () => ({ epoch: prompt.epoch, leading: prompt.leading(model) });
		expect(request()).toEqual({ epoch: compaction, leading: undefined });
		// The first request scans the epoch, the probe included: the counter sees a scan's reads.
		expect(probe.reads).toBeGreaterThan(0);

		// The turn between the requests records this model's prompt after the entries the scan already read.
		const recorded = [`this model's prompt ${"q".repeat(64)}`];
		manager.appendMessage(user("the next request"));
		prompt.record(model, recorded);
		manager.appendMessage(assistant("its answer"));
		await manager.flush();
		probe.reads = 0;
		expect(request()).toEqual({ epoch: compaction, leading: recorded });
		expect(probe.reads).toBe(0);
	});

	it("keeps AppendOnlyResponses' scan across two requests, and reads the record a turn between them adds", async () => {
		const { manager, compaction } = await resumedCompacted();
		const epoch = compaction;
		const probeId = manager.appendCustomEntry("openai-responses-prefix", {
			modelKey: PROBE_MODEL_KEY,
			epoch,
			toolNames: ["read", "gone"],
			removed: ["gone"],
		});
		await manager.flush();
		const probe = countDataReads(manager.getEntry(probeId));
		const responses = new AppendOnlyResponses(
			manager,
			() => epoch,
			() => [],
		);
		const context: Context = { systemPrompt: ["system"], messages: [] };
		const request = () => ({
			previous: responses.store(model, context).previous,
			addition: responses.addition(model, [], []),
			refusal: responses.refusal(model, "gone"),
		});
		expect(request()).toEqual({ previous: undefined, addition: undefined, refusal: undefined });
		// The first request scans the epoch, the probe included: the counter sees a scan's reads.
		expect(probe.reads).toBeGreaterThan(0);

		// The turn between the requests records this model's prefix after the entries the scan already read.
		const record = {
			modelKey: promptCacheModelKey(model, undefined),
			epoch,
			toolNames: ["read", "gone"],
			removed: ["gone"],
		};
		manager.appendMessage(user("the next request"));
		manager.appendCustomEntry("openai-responses-prefix", record);
		manager.appendMessage(assistant("its answer"));
		await manager.flush();
		probe.reads = 0;
		expect(request()).toEqual({ previous: record, addition: undefined, refusal: "Tool gone is not available." });
		expect(probe.reads).toBe(0);
	});

	it("keeps SessionMaintenance's archive miss across two Claude requests, and finds an archive a patch then adds", async () => {
		const { manager, compaction: compactionId } = await resumedCompacted(EXTENSION_SUMMARY);
		const compaction = manager.getEntry(compactionId);
		if (compaction?.type !== "compaction") throw new Error("Expected the resumed compaction");
		// No archive backs it, and its summary declares no reasoning: a Claude request looks the archive up.
		expect(compaction.preserveData).toBeUndefined();
		const registry = harness.createTestRegistry();
		registry.authStorage.keys.setRuntime("openai", "test-key");
		const { session } = harness.createTestSession({
			model: gpt,
			sessionManager: manager,
			registry,
			mock: { handler: { content: ["ok"] } },
			agent: { convertToLlm },
		});
		const messages = session.messages;
		const branch = manager.getBranchView();
		const lookups = vi.spyOn(branch, "findLast");
		const archiveScans = vi.spyOn(snapcompact, "archiveIncludesThinking");
		const request = async () => JSON.stringify(await session.convertMessagesToLlm(messages, undefined, claude));
		const first = await request();
		expect(first).toContain(EXTENSION_FACT);
		expect(first).not.toContain(ARCHIVE_TEXT);
		expect(lookups).toHaveBeenCalledTimes(1);

		// A turn between the requests adds no archive: the second request is answered from the same miss, read on the
		// same array, so a second lookup would have been counted.
		manager.appendMessage(user("the next request"));
		manager.appendMessage(assistant("its answer"));
		expect(await request()).toBe(first);
		expect(manager.getBranchView()).toBe(branch);
		expect(lookups).toHaveBeenCalledTimes(1);
		expect(archiveScans).not.toHaveBeenCalled();

		// A patch gives the summary's own compaction an archive in place. The branch view keeps its identity; the body
		// revision changes, so the next request reads the compaction its link names again, without a branch search, and
		// finds the archive.
		const text = `¶think: ${REASONING}\n¶ai: ${ARCHIVE_TEXT}`;
		const archive: snapcompact.Archive = {
			frames: [],
			totalChars: text.length,
			truncatedChars: 0,
			text,
			textHead: text,
		};
		expect(snapcompact.archiveIncludesThinking(EXTENSION_SUMMARY, archive)).toBe(true);
		archiveScans.mockClear();
		const revision = manager.bodyRevision;
		await manager.patchEntries([
			{ entryId: compactionId, entry: { preserveData: { [snapcompact.PRESERVE_KEY]: archive } } },
		]);
		expect(manager.bodyRevision).toBeGreaterThan(revision);
		expect(manager.getBranchView()).toBe(branch);
		const third = await request();
		// The archive was found and read: Claude gets its text without reasoning in place of the plain summary.
		expect(lookups).toHaveBeenCalledTimes(1);
		expect(archiveScans).toHaveBeenCalled();
		expect(third).toContain(ARCHIVE_TEXT);
		expect(third).toContain(EXTENSION_FACT);
		expect(third).not.toContain(REASONING);
	});

	/** A session on `reader` over `manager`, whose requests a mock answers. */
	function startSession(manager: SessionManager, reader: Model): harness.TestSession {
		const registry = harness.createTestRegistry();
		registry.authStorage.keys.setRuntime("openai", "test-key");
		return harness.createTestSession({
			model: reader,
			sessionManager: manager,
			registry,
			mock: { handler: { content: ["ok"] } },
			agent: { convertToLlm },
		});
	}

	it("finds an archive a patch adds in a tool loop after the loop's first request found none", async () => {
		const { manager, compaction } = await resumedCompacted(EXTENSION_SUMMARY);
		const { session, mock } = startSession(manager, claude);
		// The loop's first request finds no archive; its tool turn then gives the compaction one in place.
		mock.push(async () => {
			await manager.patchEntries([{ entryId: compaction, entry: { preserveData: textArchive(ARCHIVE_TEXT) } }]);
			return { content: [{ type: "toolCall", name: "missing_tool", arguments: {} }] };
		});
		await session.prompt("Continue.");
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(2);
		const [first, second] = mock.calls.map(call => JSON.stringify(call.context.messages));
		expect(first).toContain(EXTENSION_FACT);
		expect(first).not.toContain(ARCHIVE_TEXT);
		expect(second).toContain(EXTENSION_FACT);
		expect(second).toContain(ARCHIVE_TEXT);
		expect(second).not.toContain(REASONING);
	});

	it("sends a summary without the archive a patch removes after a request found it", async () => {
		const { manager, compaction } = await resumedCompacted(EXTENSION_SUMMARY);
		const { session } = startSession(manager, gpt);
		const messages = session.messages;
		const request = async (reader: Model) =>
			JSON.stringify(await session.convertMessagesToLlm(messages, undefined, reader));
		const readers = [claudeFrames, claude];
		const plain: string[] = [];
		for (const reader of readers) plain.push(await request(reader));
		for (const sent of plain) {
			expect(sent).toContain(EXTENSION_FACT);
			expect(sent).not.toContain(ARCHIVE_TEXT);
		}

		await manager.patchEntries([{ entryId: compaction, entry: { preserveData: textArchive(ARCHIVE_TEXT) } }]);
		// A text reader finds the archive without asking whether it replays reasoning.
		expect(await request(claude)).toContain(ARCHIVE_TEXT);

		// A patch removes the archive in place, leaving an empty slot; the compaction and its summary message stay.
		await manager.patchEntries([
			{ entryId: compaction, entry: { preserveData: { [snapcompact.PRESERVE_KEY]: {} } } },
		]);
		const entry = manager.getEntry(compaction);
		expect(entry?.type === "compaction" && snapcompact.getPreservedArchive(entry.preserveData)).toBeFalsy();
		for (const [index, reader] of readers.entries()) {
			expect(await request(reader)).toBe(plain[index]!);
		}
	});

	it("sends the archive a patch puts in place of the one a request found", async () => {
		const { manager, compaction } = await resumedCompacted(EXTENSION_SUMMARY);
		const { session } = startSession(manager, gpt);
		const messages = session.messages;
		const request = async () => JSON.stringify(await session.convertMessagesToLlm(messages, undefined, claude));
		await manager.patchEntries([{ entryId: compaction, entry: { preserveData: textArchive(ARCHIVE_TEXT) } }]);
		expect(await request()).toContain(ARCHIVE_TEXT);

		await manager.patchEntries([{ entryId: compaction, entry: { preserveData: textArchive(REPLACEMENT_TEXT) } }]);
		const after = await request();
		expect(after).toContain(EXTENSION_FACT);
		expect(after).toContain(REPLACEMENT_TEXT);
		expect(after).not.toContain(ARCHIVE_TEXT);
		expect(after).not.toContain(REASONING);
	});

	it("reads a summary's archive again after a patch replaces it, with no branch search, and not after another field changes", async () => {
		const { manager, compaction } = await resumedCompacted(EXTENSION_SUMMARY);
		const { session } = startSession(manager, gpt);
		const messages = session.messages;
		const request = async () => JSON.stringify(await session.convertMessagesToLlm(messages, undefined, claude));
		await manager.patchEntries([{ entryId: compaction, entry: { preserveData: textArchive(ARCHIVE_TEXT) } }]);
		const lookups = vi.spyOn(manager.getBranchView(), "findLast");
		const first = await request();
		expect(first).toContain(ARCHIVE_TEXT);
		expect(lookups).toHaveBeenCalledTimes(1);

		const revision = manager.bodyRevision;
		await manager.patchEntries([{ entryId: compaction, entry: { tokensAfter: 123 } }]);
		expect(manager.bodyRevision).toBeGreaterThan(revision);
		expect(await request()).toBe(first);
		expect(lookups).toHaveBeenCalledTimes(1);

		await manager.patchEntries([{ entryId: compaction, entry: { preserveData: textArchive(REPLACEMENT_TEXT) } }]);
		// The link names the compaction: its replaced archive is read without a branch search.
		expect(await request()).toContain(REPLACEMENT_TEXT);
		expect(lookups).toHaveBeenCalledTimes(1);
	});
});
