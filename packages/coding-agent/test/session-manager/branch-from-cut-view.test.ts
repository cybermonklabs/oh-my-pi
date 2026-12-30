/**
 * `SessionManager.getBranchFromCut()` is the manager's memo, as `getBranchView()` is: the same array while the branch,
 * the cut, the compactions the cut comes from and the entry bodies do not change, grown at its end by an entry appended
 * to the leaf, and a new array once any of them changes. `SessionMaintenance`'s archive lookup, which keeps its misses by
 * the branch view it searched, answers again once a patch changes an entry in place.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { type GeneratedProvider, getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { COLLECT_DEADLINE_MS, collected } from "../helpers/gc";
import {
	assistant,
	type GeneratedSession,
	generateSession,
	OPENAI_NATIVE_COMPACTION,
	user,
} from "../session/resume-tail-fixture";

const KiB = 1024;
const MiB = 1024 * KiB;
const TIMEOUT = 60_000;
const REASONING = "PRIVATE-REASONING";

function bundled(provider: GeneratedProvider, modelId: string): Model {
	const found = getBundledModel(provider, modelId);
	if (!found) throw new Error(`Expected bundled ${provider}/${modelId}`);
	return found;
}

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
}

/** Counts how often an archive lookup (`SessionMaintenance.#archiveEntry`) reads `entry` from now on. */
function countArchiveLookups(entry: SessionEntry): { visits: number } {
	const { type } = entry;
	const counter = { visits: 0 };
	Object.defineProperty(entry, "type", {
		configurable: true,
		enumerable: true,
		get() {
			if (new Error().stack?.includes("archiveEntry")) counter.visits++;
			return type;
		},
	});
	return counter;
}

/** A weak reference to the array `getBranchFromCut()` hands out now, with no strong reference left in this frame. */
function weakFromCut(manager: SessionManager): WeakRef<object> {
	return new WeakRef(manager.getBranchFromCut());
}

describe("getBranchFromCut()", () => {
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

	/** A generated session, resumed: one compaction about 300 KB before the end that keeps the last 100 KB. */
	async function openCompacted(): Promise<FromCutSession> {
		const dir = TempDir.createSync("@omp-branch-from-cut-");
		cleanups.push(() => dir.removeSync());
		const generated = await generateSession(dir.path(), 1.5 * MiB, { lastBefore: 300 * KiB });
		const manager = await SessionManager.open(generated.file, dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		cleanups.push(() => manager.close());
		return { manager, generated };
	}

	/** The branch from the entry `fromCut` starts at, as a fresh copy would give it. */
	function freshFromCut(manager: SessionManager, fromCut: readonly SessionEntry[]): string[] {
		const branch = manager.getBranchView();
		const start = branch.indexOf(fromCut[0]!);
		expect(start).toBeGreaterThanOrEqual(0);
		return branch.slice(start).map(entry => entry.id);
	}

	it(
		"returns the same array on each call while nothing changes",
		async () => {
			const { manager, generated } = await openCompacted();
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
			const { manager } = await openCompacted();
			const branch = manager.getBranchView();
			const before = manager.getBranchFromCut();
			const length = before.length;
			const appended = manager.appendMessage(user("one more request"));
			// The branch view grows in place: the append changes neither the branch view nor the cut.
			expect(manager.getBranchView()).toBe(branch);
			// A holder sees the entry before it calls again, as a holder of the branch view does.
			expect(before).toHaveLength(length + 1);
			expect(before.at(-1)?.id).toBe(appended);
			expect(before.at(-1)).toBe(branch.at(-1));
			const after = manager.getBranchFromCut();
			expect(after).toBe(before);
			expect(after.map(entry => entry.id)).toEqual(freshFromCut(manager, after));
		},
		TIMEOUT,
	);

	it(
		"returns a new array after the leaf moves, and leaves the one it handed out as it was",
		async () => {
			const { manager } = await openCompacted();
			const branch = manager.getBranchView();
			const before = manager.getBranchFromCut();
			const length = before.length;
			const leafBefore = before.at(-1)?.id;
			const target = before.at(-3)!.id;
			manager.branch(target);
			expect(manager.getBranchView()).not.toBe(branch);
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
			const { manager, generated } = await openCompacted();
			const branch = manager.getBranchView();
			const before = manager.getBranchFromCut();
			const length = before.length;
			const kept = before.at(-2)!.id;
			const compaction = manager.appendCompaction("a later summary", undefined, kept, 1000);
			// The compaction extends the leaf: only the cut changed. The array handed out grows with the branch view.
			expect(manager.getBranchView()).toBe(branch);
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
			const { manager, generated } = await openCompacted();
			const branch = manager.getBranchView();
			const before = manager.getBranchFromCut();
			const length = before.length;
			// Compacted again with no new turn: the new compaction keeps the entry the open's compaction kept.
			const compaction = manager.appendCompaction("the same turns again", undefined, generated.cut, 1000);
			expect(manager.getBranchView()).toBe(branch);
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
			const { manager } = await openCompacted();
			const branch = manager.getBranchView();
			const before = manager.getBranchFromCut();
			const length = before.length;
			const target = before.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
			if (!target) throw new Error("Expected an assistant entry after the cut");
			const revision = manager.bodyRevision;
			await manager.patchEntries([{ entryId: target.id, message: { continued: true } }]);
			expect(manager.bodyRevision).toBeGreaterThan(revision);
			// The patch record extends the leaf and moves no cut: only the body revision changed.
			expect(manager.getBranchView()).toBe(branch);
			expect(before).toHaveLength(length + 1);
			expect(before.at(-1)).toBe(branch.at(-1));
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
			const { manager } = await openCompacted();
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
		"keeps SessionMaintenance's archive miss across two Claude requests, and finds an archive a patch then adds",
		async () => {
			const { manager, generated } = await openCompacted();
			const compaction = manager.getEntry(generated.compactions.at(-1)!);
			if (compaction?.type !== "compaction") throw new Error("Expected the open's compaction");
			// No archive backs it, and its summary declares no reasoning: a Claude request looks the archive up.
			expect(compaction.preserveData).toBeUndefined();
			const session = startSession(manager);
			const fromCut = manager.getBranchFromCut();
			const lookups = countArchiveLookups(compaction);
			const archiveScans = vi.spyOn(snapcompact, "archiveIncludesThinking");
			const request = async () =>
				JSON.stringify(await session.convertMessagesToLlm(session.messages, undefined, claude));
			const first = await request();
			expect(first).toContain(compaction.summary);
			expect(lookups.visits).toBe(1);

			// A turn between the requests adds no archive: the second request is answered from the same miss.
			manager.appendMessage(user("the next request"));
			manager.appendMessage(assistant("its answer", "anthropic"));
			expect(await request()).toBe(first);
			expect(manager.getBranchFromCut()).toBe(fromCut);
			expect(lookups.visits).toBe(1);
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
			const third = await request();
			// The archive was found and read: Claude gets its view without reasoning in place of the plain summary.
			expect(archiveScans).toHaveBeenCalled();
			expect(third).not.toBe(first);
			expect(third).not.toContain(REASONING);
			expect(manager.getBranchFromCut()[0]).toBe(fromCut[0]);
			expect(manager.getBranchFromCut()).not.toBe(fromCut);
		},
		TIMEOUT,
	);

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
			const branch = manager.getBranchView();

			manager.buildSessionContext({ model: gpt });
			const forGpt = manager.getBranchFromCut();
			expect(forGpt[0]?.id).toBe(keptByNewer);
			expect(manager.getBranchFromCut()).toBe(forGpt);

			// The branch view and the bodies stay; only the compaction the cut comes from changes.
			manager.buildSessionContext({ model: claude });
			expect(manager.getBranchView()).toBe(branch);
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
});
