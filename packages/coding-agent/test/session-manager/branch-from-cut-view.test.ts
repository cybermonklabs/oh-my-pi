/**
 * `SessionManager.getBranchFromCut()` is the manager's memo, as `getBranchView()` is: the same array while the
 * branch, the cut, the compactions the cut comes from and the entry bodies do not change, grown at its end by an
 * entry appended to the leaf, and a new array once any of them changes. The caches that hold that array by identity
 * (`AppendOnlySystemPrompt`, `AppendOnlyResponses`, `SessionMaintenance`'s archive lookup) then keep what they read
 * across requests instead of reading the whole part from the cut again on each call, and still read what a turn
 * between the requests adds.
 *
 * Every open reads the whole session (INFRA-9191), so these run on a session whose history is loaded and whose cut
 * is a compaction inside it. The two cases whose subject is the partial read itself — the archive miss of a session
 * whose older entries are not loaded, and the array the load of those entries replaces — pin that open per case
 * (`readFromCutInThisCase`).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context, Message, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { type GeneratedProvider, getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AppendOnlyResponses } from "@oh-my-pi/pi-coding-agent/session/append-only-responses";
import {
	AppendOnlySystemPrompt,
	SYSTEM_PROMPT_CUSTOM_TYPE,
	systemPromptDigest,
} from "@oh-my-pi/pi-coding-agent/session/append-only-system-prompt";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { promptCacheModelKey } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { COLLECT_DEADLINE_MS, collected } from "../helpers/gc";
import {
	assistant,
	FullReadStorage,
	type GeneratedSession,
	generateSession,
	OPENAI_NATIVE_COMPACTION,
	user,
} from "../session/resume-tail-fixture";
import { readFromCutInThisCase } from "../helpers/read-from-cut";

const KiB = 1024;
const MiB = 1024 * KiB;
const TIMEOUT = 60_000;
/** A key no request of these tests names: its records are read only by a cache's scan. */
const PROBE_MODEL_KEY = "probe/another-model";
const REASONING = "PRIVATE-REASONING";

function bundled(provider: GeneratedProvider, modelId: string): Model {
	const found = getBundledModel(provider, modelId);
	if (!found) throw new Error(`Expected bundled ${provider}/${modelId}`);
	return found;
}

const model = bundled("anthropic", "claude-sonnet-4-5");
const gpt = bundled("openai", "gpt-5.4");
const claude = bundled("anthropic", "claude-opus-5-5");

/** Turns with GPT reasoning, long enough for snapcompact to image the middle of their archive. */
function archivedTurns(): Message[] {
	const filler = "the quick brown fox jumps over the lazy dog. ".repeat(20);
	const usage: AssistantMessage["usage"] = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	return Array.from({ length: 40 }, (_, i): Message[] => [
		{ role: "user", content: `turn ${i}: ${filler}`, timestamp: Date.now() },
		{
			role: "assistant",
			content: [
				{ type: "thinking", thinking: `${REASONING} ${i}: ${filler}` },
				{ type: "text", text: `reply ${i}: ${filler}` },
			],
			api: gpt.api,
			provider: gpt.provider,
			model: gpt.id,
			stopReason: "stop",
			usage,
			timestamp: Date.now(),
		},
	]).flat();
}

interface FromCutSession {
	manager: SessionManager;
	generated: GeneratedSession;
	/** Whether the open read the entries before the cut: true unless the case pinned the open to the cut. */
	historyLoaded: boolean;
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

/** A weak reference to the array `getBranchFromCut()` hands out now, with no strong reference left in this frame. */
function weakFromCut(manager: SessionManager): WeakRef<object> {
	return new WeakRef(manager.getBranchFromCut());
}

describe("getBranchFromCut() as the manager's memo", () => {
	const cleanups: Array<() => Promise<void> | void> = [];
	const originalAgentDir = getAgentDir();
	let agentDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeAll(async () => {
		agentDir = TempDir.createSync("@omp-branch-from-cut-agent-");
		setAgentDir(path.join(agentDir.path(), "agent"));
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime("openai", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	afterAll(() => {
		authStorage.close();
		setAgentDir(originalAgentDir);
		agentDir.removeSync();
	});

	/** An agent session on GPT over `manager`, its context the one `manager` builds; no request leaves the process. */
	function startSession(manager: SessionManager): AgentSession {
		const mock = createMockModel({ handler: { content: ["ok"] } });
		const agent = new Agent({
			initialState: {
				model: gpt,
				systemPrompt: ["Test"],
				tools: [],
				messages: manager.buildSessionContext().messages,
			},
			convertToLlm,
			streamFn: mock.stream,
		});
		const session = new AgentSession({
			agent,
			sessionManager: manager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
		});
		cleanups.push(() => session.dispose());
		return session;
	}

	/**
	 * A generated session with one compaction about 300 KB before its end, so the branch from the cut on is a part of
	 * the branch. The open reads it whole, as every open does (INFRA-9191), unless the case pinned the open to the cut
	 * (`readFromCutInThisCase`) and the storage can read from an offset. `whole` asks for a storage that cannot read
	 * from an offset, which reads every session whole however the switch stands.
	 */
	async function openFromCut(whole = false): Promise<FromCutSession> {
		const dir = TempDir.createSync("@omp-branch-from-cut-");
		cleanups.push(() => dir.removeSync());
		// One compaction about 300 KB before the end that keeps the last 100 KB: the cut sits inside the branch.
		const generated = await generateSession(dir.path(), 1.5 * MiB, { lastBefore: 300 * KiB });
		const storage = whole ? new FullReadStorage() : new FileSessionStorage();
		const manager = await SessionManager.open(generated.file, dir.path(), storage, { suppressBreadcrumb: true });
		cleanups.push(() => manager.close());
		const historyLoaded = whole || !SessionManager.readFromCut;
		expect(manager.isHistoryLoaded()).toBe(historyLoaded);
		return { manager, generated, historyLoaded };
	}

	/** The loaded branch from the entry `fromCut` starts at, as a fresh copy would give it. */
	function freshFromCut(manager: SessionManager, fromCut: readonly SessionEntry[]): string[] {
		const loaded = manager.getLoadedBranch();
		const start = loaded.indexOf(fromCut[0]!);
		expect(start).toBeGreaterThanOrEqual(0);
		return loaded.slice(start).map(entry => entry.id);
	}

	it(
		"returns the same array on each call while nothing changes",
		async () => {
			const { manager, generated } = await openFromCut();
			const first = manager.getBranchFromCut();
			expect(first[0]?.id).toBe(generated.cut);
			expect(first.some(entry => entry.id === generated.compactions.at(-1))).toBe(true);
			expect(manager.getBranchFromCut()).toBe(first);
			expect(manager.getBranchFromCut()).toBe(first);
			expect(first.map(entry => entry.id)).toEqual(freshFromCut(manager, first));
		},
		TIMEOUT,
	);

	it(
		"grows the array it handed out at its end in the same step as the branch view when an entry extends the leaf",
		async () => {
			const { manager } = await openFromCut();
			const loaded = manager.getLoadedBranch();
			const before = manager.getBranchFromCut();
			const length = before.length;
			const appended = manager.appendMessage(user("one more request"));
			// The loaded branch view grows in place: the append changes neither the branch view nor the cut.
			expect(manager.getLoadedBranch()).toBe(loaded);
			// A holder sees the entry before it calls again, as a holder of the branch view does.
			expect(before).toHaveLength(length + 1);
			expect(before.at(-1)?.id).toBe(appended);
			expect(before.at(-1)).toBe(loaded.at(-1));
			const after = manager.getBranchFromCut();
			expect(after).toBe(before);
			expect(after.map(entry => entry.id)).toEqual(freshFromCut(manager, after));
		},
		TIMEOUT,
	);

	it(
		"returns a new array after the leaf moves, and leaves the one it handed out as it was",
		async () => {
			const { manager } = await openFromCut();
			const loaded = manager.getLoadedBranch();
			const before = manager.getBranchFromCut();
			const length = before.length;
			const leafBefore = before.at(-1)?.id;
			const target = before.at(-3)!.id;
			manager.branch(target);
			expect(manager.getLoadedBranch()).not.toBe(loaded);
			const after = manager.getBranchFromCut();
			expect(after).not.toBe(before);
			expect(after.at(-1)?.id).toBe(target);
			expect(after).toHaveLength(length - 2);
			expect(after.map(entry => entry.id)).toEqual(freshFromCut(manager, after));
			expect(before).toHaveLength(length);
			expect(before.at(-1)?.id).toBe(leafBefore);
			expect(manager.getBranchFromCut()).toBe(after);
			// An entry on the new leaf grows the new array only.
			const appended = manager.appendMessage(user("a request on the earlier leaf"));
			expect(after.at(-1)?.id).toBe(appended);
			expect(before).toHaveLength(length);
		},
		TIMEOUT,
	);

	it(
		"returns a new array when a compaction appended to the leaf moves the cut",
		async () => {
			const { manager, generated } = await openFromCut();
			const loaded = manager.getLoadedBranch();
			const before = manager.getBranchFromCut();
			const length = before.length;
			const kept = before.at(-2)!.id;
			const compaction = manager.appendCompaction("a later summary", undefined, kept, 1000);
			// The compaction extends the leaf: only the cut changed. The array handed out grows with the branch view.
			expect(manager.getLoadedBranch()).toBe(loaded);
			expect(before).toHaveLength(length + 1);
			expect(before.at(-1)?.id).toBe(compaction);
			const after = manager.getBranchFromCut();
			expect(after).not.toBe(before);
			expect(after[0]?.id).toBe(kept);
			expect(after).toHaveLength(3);
			expect(after.map(entry => entry.id)).toEqual(freshFromCut(manager, after));
			expect(before[0]?.id).toBe(generated.cut);
			expect(manager.getBranchFromCut()).toBe(after);
			// Once a call replaced it, the earlier array no longer grows.
			const appended = manager.appendMessage(user("a request after the later compaction"));
			expect(after.at(-1)?.id).toBe(appended);
			expect(before).toHaveLength(length + 1);
		},
		TIMEOUT,
	);

	it(
		"returns a new array when a compaction appended to the leaf keeps the same cut",
		async () => {
			const { manager, generated } = await openFromCut();
			const loaded = manager.getLoadedBranch();
			const before = manager.getBranchFromCut();
			const length = before.length;
			// Compacted again with no new turn: the new compaction keeps the entry the open's compaction kept.
			const compaction = manager.appendCompaction("the same turns again", undefined, generated.cut, 1000);
			expect(manager.getLoadedBranch()).toBe(loaded);
			expect(before).toHaveLength(length + 1);
			expect(before.at(-1)?.id).toBe(compaction);
			const after = manager.getBranchFromCut();
			expect(after).not.toBe(before);
			expect(after[0]?.id).toBe(generated.cut);
			expect(after).toHaveLength(length + 1);
			expect(after.at(-1)?.id).toBe(compaction);
			expect(after.map(entry => entry.id)).toEqual(freshFromCut(manager, after));
			expect(manager.getBranchFromCut()).toBe(after);
			const appended = manager.appendMessage(user("a request after the second compaction"));
			expect(after.at(-1)?.id).toBe(appended);
			expect(before).toHaveLength(length + 1);
		},
		TIMEOUT,
	);

	it(
		"returns a new array after a patch changes an entry's body in place",
		async () => {
			const { manager, historyLoaded } = await openFromCut();
			const loaded = manager.getLoadedBranch();
			const before = manager.getBranchFromCut();
			const length = before.length;
			const target = before.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
			if (!target) throw new Error("Expected an assistant entry after the cut");
			const revision = manager.bodyRevision;
			await manager.patchEntries([{ entryId: target.id, message: { continued: true } }]);
			expect(manager.bodyRevision).toBeGreaterThan(revision);
			// The patch record extends the leaf, moves no cut and reads no entry the open left: only the body revision
			// changed.
			expect(manager.getLoadedBranch()).toBe(loaded);
			expect(manager.isHistoryLoaded()).toBe(historyLoaded);
			expect(before).toHaveLength(length + 1);
			expect(before.at(-1)).toBe(loaded.at(-1));
			const after = manager.getBranchFromCut();
			expect(after).not.toBe(before);
			expect(after[0]).toBe(before[0]);
			expect(after).toHaveLength(length + 1);
			expect(after.map(entry => entry.id)).toEqual(freshFromCut(manager, after));
			expect(manager.getBranchFromCut()).toBe(after);
			const appended = manager.appendMessage(user("a request after the patch"));
			expect(after.at(-1)?.id).toBe(appended);
			expect(before).toHaveLength(length + 1);
		},
		TIMEOUT,
	);

	it(
		"holds the array it hands out until the manager releases its entries",
		async () => {
			const { manager } = await openFromCut();
			const ref = weakFromCut(manager);
			// The manager keeps its memo: nothing else holds the array.
			expect(await collected(ref, 1_000)).toBe(false);
			await manager.close();
			manager.releaseRetainedEntries();
			expect(await collected(ref, COLLECT_DEADLINE_MS)).toBe(true);
			// Read after the wait, so the manager stays reachable through it.
			expect(manager.getBranchFromCut()).toEqual([]);
		},
		TIMEOUT,
	);

	it(
		"keeps AppendOnlySystemPrompt's scans across two requests, and reads the record a turn between them adds",
		async () => {
			const { manager, generated } = await openFromCut();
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
			const request = () => ({
				epoch: prompt.epoch,
				keepsPrompt: prompt.keepsPrompt(),
				leading: prompt.leading(model),
			});
			const epoch = generated.compactions.at(-1)!;
			expect(request()).toEqual({ epoch, keepsPrompt: true, leading: undefined });
			// The first request scans the epoch, the probe included: the counter sees a scan's reads.
			expect(probe.reads).toBeGreaterThan(0);

			// The turn between the requests records this model's prompt after the entries the scans already read.
			const recorded = [`this model's prompt ${"q".repeat(64)}`];
			manager.appendMessage(user("the next request"));
			prompt.record(model, recorded, recorded);
			manager.appendMessage(assistant("its answer", "anthropic"));
			await manager.flush();
			probe.reads = 0;
			expect(request()).toEqual({ epoch, keepsPrompt: true, leading: recorded });
			expect(probe.reads).toBe(0);
		},
		TIMEOUT,
	);

	it(
		"keeps AppendOnlyResponses' scan across two requests, and reads the record a turn between them adds",
		async () => {
			const { manager } = await openFromCut();
			const prompt = new AppendOnlySystemPrompt(manager);
			const epoch = prompt.epoch;
			const probeId = manager.appendCustomEntry("openai-responses-prefix", {
				modelKey: PROBE_MODEL_KEY,
				epoch,
				toolNames: ["read", "gone"],
				removed: ["gone"],
			});
			await manager.flush();
			const probe = countDataReads(manager.getEntry(probeId));
			const responses = new AppendOnlyResponses(manager, prompt, () => []);
			const context: Context = { systemPrompt: ["system"], messages: [] };
			const request = () => ({
				retainsPrefix: responses.retainsPrefix(),
				previous: responses.store(model, context).previous,
				addition: responses.addition(model, [], []),
				refusal: responses.refusal(model, "gone"),
			});
			expect(request()).toEqual({
				retainsPrefix: true,
				previous: undefined,
				addition: undefined,
				refusal: undefined,
			});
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
			manager.appendMessage(assistant("its answer", "openai"));
			await manager.flush();
			probe.reads = 0;
			expect(request()).toEqual({
				retainsPrefix: true,
				previous: record,
				addition: undefined,
				refusal: "Tool gone is not available.",
			});
			expect(probe.reads).toBe(0);
		},
		TIMEOUT,
	);

	for (const [opened, whole, pinned] of [
		["read from its cut", false, true],
		["read whole", true, false],
	] as const) {
		it(
			`keeps SessionMaintenance's archive miss across two Claude requests of a session ${opened}, and finds an archive a patch then adds`,
			async () => {
				// The first of these is, with the history-load case below, one of the two cases here whose subject is the
				// open that reads a session from its newest compaction's cut, off in production (INFRA-9191): the lookup
				// then keys its miss on the part the open read. The second is the production open, which reads every
				// session whole.
				using _cut = pinned ? readFromCutInThisCase() : undefined;
				const { manager, generated, historyLoaded } = await openFromCut(whole);
				// Each arm got the open its name says.
				expect(historyLoaded).toBe(!pinned);
				const compaction = manager.getEntry(generated.compactions.at(-1)!);
				if (compaction?.type !== "compaction") throw new Error("Expected the open's compaction");
				// No archive backs it, and its summary declares no reasoning: a Claude request looks the archive up.
				expect(compaction.preserveData).toBeUndefined();
				const session = startSession(manager);
				const fromCut = manager.getBranchFromCut();
				// The lookup searches one of the manager's views: the branch from the cut on, or the loaded branch (the
				// branch view once the history is loaded) for a reader that keys its miss on that view instead. Both keep
				// their identity across a turn.
				const fromCutLookups = vi.spyOn(fromCut, "findLast");
				const loadedLookups = vi.spyOn(manager.getLoadedBranch(), "findLast");
				const archiveScans = vi.spyOn(snapcompact, "archiveIncludesThinking");
				const request = async () =>
					JSON.stringify(await session.convertMessagesToLlm(session.messages, undefined, claude));
				const first = await request();
				expect(first).toContain(compaction.summary);
				expect(fromCutLookups.mock.calls.length + loadedLookups.mock.calls.length).toBe(1);

				// A turn between the requests adds no archive: the second request is answered from the same miss, read on the
				// same arrays, so a second lookup would have been counted.
				manager.appendMessage(user("the next request"));
				manager.appendMessage(assistant("its answer", "anthropic"));
				expect(await request()).toBe(first);
				expect(manager.getBranchFromCut()).toBe(fromCut);
				expect(fromCutLookups.mock.calls.length + loadedLookups.mock.calls.length).toBe(1);
				expect(archiveScans).not.toHaveBeenCalled();

				// A patch gives the summary's own compaction an archive in place: the body revision changes, so the next
				// request looks again and finds it.
				const rendered = await snapcompact.compact(
					{
						firstKeptEntryId: compaction.firstKeptEntryId,
						messagesToSummarize: archivedTurns(),
						turnPrefixMessages: [],
						tokensBefore: 100_000,
						fileOps: snapcompact.createFileOps(),
					},
					{ model: gpt },
				);
				if (!rendered.preserveData || !snapcompact.getPreservedArchive(rendered.preserveData)) {
					throw new Error("Expected the rendered archive");
				}
				await manager.patchEntries([{ entryId: compaction.id, entry: { preserveData: rendered.preserveData } }]);
				expect(manager.getBranchFromCut()[0]).toBe(fromCut[0]);
				expect(manager.getBranchFromCut()).not.toBe(fromCut);
				const third = await request();
				// The archive was found and read: Claude gets its view without reasoning in place of the plain summary.
				expect(archiveScans).toHaveBeenCalled();
				expect(third).not.toBe(first);
				expect(third).not.toContain(REASONING);
				expect(manager.isHistoryLoaded()).toBe(historyLoaded);
			},
			TIMEOUT,
		);
	}

	it(
		"returns a new array when a model switch changes which compaction the context can read",
		async () => {
			const dir = TempDir.createSync("@omp-branch-from-cut-models-");
			cleanups.push(() => dir.removeSync());
			const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
				suppressBreadcrumb: true,
			});
			cleanups.push(() => manager.close());
			manager.appendMessage(user("the first request"));
			manager.appendMessage(assistant("the first answer", "anthropic"));
			const keptByOlder = manager.appendMessage(user("the second request"));
			manager.appendMessage(assistant("the second answer", "anthropic"));
			manager.appendCompaction("the older summary", undefined, keptByOlder, 1000);
			manager.appendMessage(user("the third request"));
			manager.appendMessage(assistant("the third answer", "openai"));
			const keptByNewer = manager.appendMessage(user("the fourth request"));
			manager.appendMessage(assistant("the fourth answer", "openai"));
			// An OpenAI-native compaction: GPT replays it, Claude cannot, so Claude's context starts from the older one.
			manager.appendCompaction("the newer summary", undefined, keptByNewer, 1000, {
				preserveData: OPENAI_NATIVE_COMPACTION,
			});
			manager.appendMessage(user("the last request"));
			expect(manager.isHistoryLoaded()).toBe(true);
			const loaded = manager.getLoadedBranch();

			manager.buildSessionContext({ model: gpt });
			const forGpt = manager.getBranchFromCut();
			expect(forGpt[0]?.id).toBe(keptByNewer);
			expect(manager.getBranchFromCut()).toBe(forGpt);

			// The branch view and the bodies stay; only the compaction the cut comes from changes.
			manager.buildSessionContext({ model: claude });
			expect(manager.getLoadedBranch()).toBe(loaded);
			const forClaude = manager.getBranchFromCut();
			expect(forClaude).not.toBe(forGpt);
			expect(forClaude[0]?.id).toBe(keptByOlder);
			expect(forClaude.map(entry => entry.id)).toEqual(freshFromCut(manager, forClaude));
			expect(manager.getBranchFromCut()).toBe(forClaude);

			manager.buildSessionContext({ model: gpt });
			const back = manager.getBranchFromCut();
			expect(back).not.toBe(forClaude);
			expect(back[0]?.id).toBe(keptByNewer);
			expect(forGpt[0]?.id).toBe(keptByNewer);
			expect(forClaude[0]?.id).toBe(keptByOlder);
		},
		TIMEOUT,
	);

	it(
		"returns a new array once the history before the cut is loaded, and grows that one",
		async () => {
			// The subject here is the open that reads a session from its newest compaction's cut, off in production
			// (INFRA-9191): a session read whole has no entries left for loadHistory() to read.
			using _cut = readFromCutInThisCase();
			const { manager, generated } = await openFromCut();
			const before = manager.getBranchFromCut();
			const ids = before.map(entry => entry.id);
			const loadedBefore = manager.getLoadedBranch();
			await manager.loadHistory();
			expect(manager.isHistoryLoaded()).toBe(true);
			expect(manager.getLoadedBranch()).not.toBe(loadedBefore);
			expect(manager.getLoadedBranch().length).toBeGreaterThan(loadedBefore.length);
			const after = manager.getBranchFromCut();
			expect(after).not.toBe(before);
			expect(after[0]?.id).toBe(generated.cut);
			expect(after.map(entry => entry.id)).toEqual(ids);
			expect(manager.getBranchFromCut()).toBe(after);
			// The new array grows with the whole branch view; the one handed out before the load no longer does.
			const appended = manager.appendMessage(user("a request after the load"));
			expect(after.at(-1)?.id).toBe(appended);
			expect(manager.getBranchView().at(-1)?.id).toBe(appended);
			expect(before.map(entry => entry.id)).toEqual(ids);
		},
		TIMEOUT,
	);
});
