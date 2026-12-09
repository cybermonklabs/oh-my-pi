/**
 * The readers the published release added after the session-store members' bases, after a resume that read a session
 * from its newest compaction on: each gives what it gives after a resume that read the session whole, without a
 * walk past the cut (the fence), and the readers that run at open or every turn read no entry before the cut. Ids and
 * the clock are fixed, and each open starts from the same bytes.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Tool } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { RETRY_REPLACED_TURN_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TurnRecovery, type TurnRecoveryHost } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { TempDir } from "@oh-my-pi/pi-utils";
import { answer, toolCallAnswer } from "../helpers/anthropic-gateway";
import {
	assistant,
	deterministic,
	FIXED_NOW,
	FullReadStorage,
	type OpenedSession,
	openAgentSession,
	REOPEN_IDS,
	shapeOf,
	toolResult,
	user,
} from "./resume-tail-fixture";

const KiB = 1024;

/** What {@link generateCompactedSession} wrote. */
interface Fixture {
	dir: string;
	file: string;
	bytes: Uint8Array<ArrayBuffer>;
}

/** Appends of {@link generateCompactedSession}, each at its place in the session. */
interface FixtureSteps {
	/** Before the compaction's cut. */
	beforeCut?: (manager: SessionManager) => void;
	/** After the cut and before the compaction: among the entries the compaction keeps. */
	kept?: (manager: SessionManager) => void;
	/** After the compaction. */
	afterCompaction?: (manager: SessionManager) => void;
}

/**
 * A compacted session of about 1.2 MB at a new file under `dir`, written through `SessionManager` on file storage
 * while {@link deterministic}: `beforeCut` appends at the start, about 1,200 KiB of requests and replies follow (a
 * resume reads a session of 1 MiB or more from its newest compaction's cut on), `kept` appends, then a compaction that
 * keeps the last 25 requests and replies and what `kept` appended, then `afterCompaction` appends.
 */
async function generateCompactedSession(dir: string, steps: FixtureSteps): Promise<Fixture> {
	const undo = deterministic();
	try {
		const manager = SessionManager.create(dir, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
		manager.appendModelChange("anthropic/claude-opus-5-5");
		await manager.ensureOnDisk();
		const file = manager.getSessionFile()!;
		steps.beforeCut?.(manager);
		const storage = new FileSessionStorage();
		const until = storage.statSync(file).size + 1200 * KiB;
		const ids: string[] = [];
		for (let n = 0; storage.statSync(file).size < until; n++) {
			const text = `message ${n} `.repeat(320);
			ids.push(manager.appendMessage(n % 2 === 0 ? user(text) : assistant(text, "anthropic")));
		}
		steps.kept?.(manager);
		manager.appendCompaction("summary", undefined, ids.at(-25)!, 1000);
		steps.afterCompaction?.(manager);
		await manager.close();
		return { dir, file, bytes: await Bun.file(file).bytes() };
	} finally {
		undo();
	}
}

/** One run of a feature: its result, the history fence hits during it, and whether the history was loaded after it. */
interface Run<T> {
	result: T;
	fences: number;
	loaded: boolean;
}

/**
 * `feature` on an `AgentSession` over the fixture, once after a partial resume and once after a full one, each opened
 * with `open`'s SDK options and provider replies ({@link openAgentSession}).
 */
async function onBothPaths<T>(
	f: Fixture,
	feature: (opened: OpenedSession) => Promise<T>,
	open: { options?: Partial<CreateAgentSessionOptions>; reply?: (turn: number) => Response } = {},
): Promise<[Run<T>, Run<T>]> {
	const runs: Run<T>[] = [];
	for (const [storage, expected] of [
		[new FileSessionStorage(), "partial"],
		[new FullReadStorage(), "full"],
	] as const) {
		await Bun.write(f.file, f.bytes);
		const undo = deterministic(REOPEN_IDS);
		const fences = SessionManager.historyFenceHits.total;
		let opened: OpenedSession | undefined;
		try {
			opened = await openAgentSession(f.file, f.dir, storage, open.options, open.reply);
			expect(opened.path).toBe(expected);
			expect(opened.manager.isHistoryLoaded()).toBe(expected === "full");
			const result = await feature(opened);
			runs.push({
				result,
				fences: SessionManager.historyFenceHits.total - fences,
				loaded: opened.manager.isHistoryLoaded(),
			});
		} finally {
			await opened?.close();
			undo();
		}
	}
	return [runs[0]!, runs[1]!];
}

/** A tool definition as a `tool-definitions` entry stores it. */
function definition(name: string, description: string): Tool {
	return { name, description, parameters: { type: "object", properties: { path: { type: "string" } } } };
}

/** A reply that failed after it streamed `text`. */
function failedTurn(text: string): AssistantMessage {
	return { ...assistant(text, "anthropic"), stopReason: "error", errorMessage: "stream failed" };
}

/** The wall-clock measures a stored reply carries, which no two runs share. */
const TIMINGS: Record<string, true> = { duration: true, ttft: true };

/**
 * What a recovery left of the stored session: the shape of every entry, the newest entries whole but for their
 * {@link TIMINGS}, and the leaf.
 */
function storedOutcome(manager: SessionManager): unknown {
	const entries = manager.getEntries();
	const newest = JSON.parse(
		JSON.stringify(entries.slice(-6), (key, value) => (Object.hasOwn(TIMINGS, key) ? undefined : value)),
	);
	return { shape: shapeOf(entries), newest, leaf: manager.getLeafId() };
}

/**
 * {@link storedOutcome} and the model requests of a run on an `AgentSession`, as JSON, with each entry id minted after
 * the reopen ({@link REOPEN_IDS} on) named by its order of first appearance: the two runs mint other ids at other
 * times (the partial one names a cold store's file when it reads the entries before the cut), which changes no entry.
 */
function sessionOutcome(manager: SessionManager, requests: readonly unknown[]): string {
	const names = new Map<string, string>();
	return JSON.stringify({ stored: storedOutcome(manager), requests }).replace(/\b001[0-9a-f]{5}\b/g, id => {
		let name = names.get(id);
		if (name === undefined) {
			name = `minted-${names.size + 1}`;
			names.set(id, name);
		}
		return name;
	});
}

/**
 * `feature` on a `SessionManager` over the fixture, once after a partial resume and once after a full one, ids and
 * clock fixed: each run's result, the partial run's first.
 */
async function onBothManagers<T>(f: Fixture, feature: (manager: SessionManager) => Promise<T>): Promise<[T, T]> {
	const results: T[] = [];
	for (const [storage, full] of [
		[new FileSessionStorage(), false],
		[new FullReadStorage(), true],
	] as const) {
		await Bun.write(f.file, f.bytes);
		const undo = deterministic(REOPEN_IDS);
		const manager = await SessionManager.open(f.file, f.dir, storage, { suppressBreadcrumb: true });
		try {
			expect(manager.isHistoryLoaded()).toBe(full);
			results.push(await feature(manager));
		} finally {
			await manager.close();
			undo();
		}
	}
	return [results[0]!, results[1]!];
}

/**
 * A `TurnRecovery` over `manager` whose agent holds `messages`: the members the recoveries that drop a stored turn
 * read, every message already persisted.
 */
function recoveryOver(manager: SessionManager, messages: AgentMessage[]): TurnRecovery {
	const host = {
		agent: {
			state: { messages },
			replaceMessages: (next: AgentMessage[]) => messages.splice(0, messages.length, ...next),
			appendMessage: (message: AgentMessage) => messages.push(message),
		},
		sessionManager: manager,
		waitForSessionMessagePersistence: () => Promise.resolve(),
		persistedAssistantEntryId: () => undefined,
		withBashBranchTransition: (operation: () => void) => operation(),
		runAutoCompaction: () => Promise.resolve({ continuationScheduled: false }),
	} as unknown as TurnRecoveryHost;
	return new TurnRecovery(host, { deferFallbackChainValidation: true });
}

/** The stored message of the entry `id`. */
function storedMessage(manager: SessionManager, id: string): AgentMessage {
	const entry = manager.getEntry(id);
	if (entry?.type !== "message") throw new Error(`No message entry ${id}`);
	return entry.message;
}

/** Session tails a Retry acts on, each through another branch of `TurnRecovery.retry`. */
const RETRY_TAILS: Record<string, (manager: SessionManager) => void> = {
	// A rebuild carries the failed turn on the request before it: Retry marks it replaced by its entry.
	"a failed turn the rebuild carries": manager => {
		manager.appendMessage(user("the last request"));
		manager.appendMessage(failedTurn("a partial answer"));
	},
	// A drop mark leaves the turn out of the live context: Retry reads the stored transcript for it.
	"a failed turn the live context dropped": manager => {
		manager.appendMessage(user("the last request"));
		const failed = manager.appendMessage(failedTurn("a partial answer"));
		manager.appendCustomEntry(RETRY_REPLACED_TURN_ENTRY_TYPE, { entryId: failed, dropped: true });
	},
	// Every call of the last reply failed, then an Esc cut the turn off: Retry moves the branch back to the reply
	// and runs the calls again.
	"a failed tool batch": manager => {
		manager.appendMessage(user("run the probe"));
		manager.appendMessage({
			...assistant("", "anthropic"),
			content: [{ type: "toolCall", id: "call-probe", name: "probe", arguments: {} }],
			stopReason: "toolUse",
		});
		manager.appendMessage({ ...toolResult("probe", undefined), toolCallId: "call-probe", isError: true });
		manager.appendMessage({ ...assistant("", "anthropic"), content: [], stopReason: "aborted" });
	},
};

/** The recoveries that drop a stored failed turn, each called with the turn and the request before it. */
const DROPS: Record<
	string,
	(manager: SessionManager, prompt: AgentMessage, turn: AssistantMessage) => Promise<unknown>
> = {
	dropPersistedAssistantTurn: (manager, prompt, turn) =>
		recoveryOver(manager, [prompt, turn]).dropPersistedAssistantTurn(turn),
	dropPersistedAssistantTurnDurably: (manager, prompt, turn) =>
		recoveryOver(manager, [prompt, turn]).dropPersistedAssistantTurnDurably(turn),
	// The live context no longer holds the turn: the drop is recorded by a mark.
	recordDroppedTurn: (manager, prompt, turn) => recoveryOver(manager, [prompt]).recordDroppedTurn(turn),
	// No compaction runs: the turn is taken out, then restored.
	runRecoveryCompactionWithRollback: (manager, prompt, turn) =>
		recoveryOver(manager, [prompt, turn]).runRecoveryCompactionWithRollback("overflow", turn, {
			autoContinue: false,
		}),
};

/** A turn that started a checkpoint: the request, the reply that called `checkpoint`, and the call's result. */
function appendCheckpointTurn(manager: SessionManager): void {
	manager.appendMessage(user("explore behind a checkpoint"));
	manager.appendMessage({
		...assistant("", "anthropic"),
		content: [{ type: "toolCall", id: "call-checkpoint", name: "checkpoint", arguments: { goal: "explore" } }],
		stopReason: "toolUse",
	});
	manager.appendMessage({
		...toolResult("checkpoint", { startedAt: new Date(FIXED_NOW).toISOString() }),
		toolCallId: "call-checkpoint",
	});
}

/** Where the pending checkpoint a resume restores lies: before the newest compaction's cut, or after it. */
const CHECKPOINT_PLACES: Record<string, FixtureSteps> = {
	"before the cut": { beforeCut: appendCheckpointTurn },
	"after the cut": { afterCompaction: appendCheckpointTurn },
};

describe("release readers after a partial resume", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	// The definitions a session stored for the tools its requests sent are given to the agent as sent at open
	// (`SessionTools.#restoreSentToolDefinitions`), so a tool withdrawn before a restart keeps its bytes. Read by a
	// whole-branch walk, a partial resume failed to open at all.
	it("gives the agent the tool definitions a full resume gives it, without reading the entries before the cut", async () => {
		using dir = TempDir.createSync("@omp-resume-release-tools-");
		const f = await generateCompactedSession(dir.path(), {
			beforeCut: manager => {
				manager.appendCustomEntry("tool-definitions", [
					definition("probe", "first probe"),
					definition("lint", "lint"),
				]);
			},
			afterCompaction: manager => {
				manager.appendCustomEntry("tool-definitions", [definition("probe", "second probe")]);
				manager.appendMessage(user("the last request"));
				manager.appendMessage(assistant("the last answer", "anthropic"));
			},
		});
		const [partial, full] = await onBothPaths(f, async ({ session, requests }) => {
			const atOpen = {
				probe: session.agent.sentToolDefinition("probe") ?? null,
				lint: session.agent.sentToolDefinition("lint") ?? null,
			};
			await session.prompt("the next request");
			expect(requests).toHaveLength(1);
			return JSON.stringify({ atOpen, request: requests[0] });
		});
		// The partial resume reads no entry before the cut, at open or for the first request.
		expect(partial).toMatchObject({ fences: 0, loaded: false });
		expect(partial.result).toBe(full.result);
		expect(JSON.parse(partial.result).atOpen).toEqual({
			probe: definition("probe", "second probe"),
			lint: definition("lint", "lint"),
		});
	}, 120_000);

	// The recoveries find a turn's entry, and the marks that name it, on the whole stored branch, and copy the rows
	// after a dropped turn, a compaction among them. Each read the history first: a whole-branch walk met the fence.
	it.each(Object.keys(DROPS))(
		"%s changes the stored session as after a full resume",
		async drop => {
			using dir = TempDir.createSync("@omp-resume-release-drop-");
			let prompt = "";
			let failed = "";
			const f = await generateCompactedSession(dir.path(), {
				// The failed turn lies among the kept entries, so the rows after it hold the compaction.
				kept: manager => {
					prompt = manager.appendMessage(user("the failing request"));
					failed = manager.appendMessage(failedTurn("a partial answer"));
				},
				afterCompaction: manager => {
					manager.appendMessage(user("a request after the compaction"));
					manager.appendMessage(assistant("an answer after the compaction", "anthropic"));
				},
			});
			const [partial, full] = await onBothManagers(f, async manager => {
				const turn = storedMessage(manager, failed) as AssistantMessage;
				await DROPS[drop]!(manager, storedMessage(manager, prompt), turn);
				return JSON.stringify(storedOutcome(manager));
			});
			expect(partial).toBe(full);
		},
		120_000,
	);

	// Retry finds the failed turn's entry, its marks, or the reply whose calls it runs again, on the whole stored
	// branch; it reads the history first, as a whole-branch walk met the fence.
	it.each(Object.keys(RETRY_TAILS))(
		"retries %s as after a full resume",
		async tail => {
			using dir = TempDir.createSync("@omp-resume-release-retry-");
			const f = await generateCompactedSession(dir.path(), { afterCompaction: RETRY_TAILS[tail] });
			const [partial, full] = await onBothPaths(f, async ({ session, manager, requests }) => {
				const retried = await session.retry();
				await session.waitForIdle();
				return { retried, requests: requests.length, outcome: sessionOutcome(manager, requests) };
			});
			expect(partial.result.outcome).toBe(full.result.outcome);
			expect(partial.result).toMatchObject({ retried: true, requests: 1 });
		},
		120_000,
	);

	// A resume of a turn cut off before any output marks the cut-off turn it drops by its entry, found on the whole
	// stored branch; it reads the history first, as a whole-branch walk met the fence.
	it("resumes a cut-off turn as after a full resume", async () => {
		using dir = TempDir.createSync("@omp-resume-release-cut-off-");
		const f = await generateCompactedSession(dir.path(), {
			afterCompaction: manager => {
				manager.appendMessage(user("the last request"));
				manager.appendMessage({ ...assistant("", "anthropic"), content: [], stopReason: "aborted" });
			},
		});
		const [partial, full] = await onBothPaths(f, async ({ session, manager, requests }) => {
			await session.resume();
			await session.waitForIdle();
			return { requests: requests.length, outcome: sessionOutcome(manager, requests) };
		});
		expect(partial.result.outcome).toBe(full.result.outcome);
		expect(partial.result.requests).toBe(1);
	}, 120_000);

	// A rewind reads the exploration branch whole and moves back to the checkpoint; it reads the history first, as the
	// whole-branch walk met the fence, and a checkpoint before the cut was not found and the branch fell back to root.
	it.each(Object.keys(CHECKPOINT_PLACES))(
		"rewinds to a checkpoint %s as after a full resume",
		async place => {
			using dir = TempDir.createSync("@omp-resume-release-rewind-");
			const f = await generateCompactedSession(dir.path(), CHECKPOINT_PLACES[place]!);
			const [partial, full] = await onBothPaths(
				f,
				async ({ session, manager, requests }) => {
					expect(session.getCheckpointState()).toBeDefined();
					await session.prompt("rewind with the findings");
					await session.waitForIdle();
					expect(session.getLastCompletedRewind()?.report).toBe("the findings");
					return { requests: requests.length, outcome: sessionOutcome(manager, requests) };
				},
				{
					options: {
						toolNames: ["checkpoint", "rewind"],
						settings: Settings.isolated({
							"compaction.enabled": false,
							"retry.enabled": false,
							"checkpoint.enabled": true,
						}),
					},
					reply: turn => (turn === 1 ? toolCallAnswer(turn, "rewind", { report: "the findings" }) : answer(turn)),
				},
			);
			expect(partial.result.outcome).toBe(full.result.outcome);
			expect(partial.result.requests).toBe(2);
		},
		120_000,
	);
});
