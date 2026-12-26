/**
 * Contract: replaying a fixed recent tail reads entries independently of session size when the requested calls have
 * recent valid markers, or their ids have never been observed in valid markers by the current tool-facts index and
 * share no 64-bit hash with one that has. Replay lists no copy of every session entry. It searches the selected branch
 * range backwards for requested ids the index says may have a marker, stopping when their newest valid markers are
 * found or the range is exhausted. An earlier marker requires a longer walk. A stale retained id, an id whose hash
 * equals a retained one's, or valid markers outside the selected range can exhaust that range. The replay dates a
 * call from its newest valid marker within the range and otherwise leaves it untimed. Settled background-job frames
 * (`job_result`) come from the session's index.
 * The bounded fixtures compare 200 and 2,000 rounds after the session's reducers have folded. The retry fixture
 * preserves timing from an older marker; the off-branch and invalidated fixtures preserve untimed cards without
 * imposing an entry-visits bound.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AgentMessage, createSyntheticToolResultMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import {
	TOOL_EXECUTION_START_CUSTOM_TYPE,
	toolExecutionStartTimes,
	turnTailReducer,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import type { SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import type { CustomEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { JOB_RESULT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/transcript/tool-execution";
import { ZERO_USAGE } from "../../helpers/agent-session-9";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";

/** Rounds the replay draws: the newest ones, the same at both sizes. */
const REPLAYED_ROUNDS = 3;
/** Every this many rounds, the round's call ran a background job that settled after it returned. */
const JOB_EVERY = 5;
/** Entries a replay may read at the larger size beyond the smaller: none, give or take a round's. */
const SLACK = 8;
const T0 = Date.parse("2026-12-01T08:00:00.000Z");
/** The round whose call id the newest round of a `retried` session runs again. */
const RETRIED_ROUND = 1;

/**
 * What the rounds of a session hold of their calls' starts: a marker for every call; none for the newest drawn call;
 * none at all, as a session written before markers; a fork's result for the newest drawn call, which never ran; for
 * the newest drawn call, a second run of an older round's call id, whose only marker is that round's, before the
 * compaction that keeps the drawn rounds; a marker for the newest drawn call on another branch only; or one whose time
 * a change in place made invalid.
 */
type Shape = "marked" | "newest unmarked" | "legacy" | "never ran" | "retried" | "marked elsewhere" | "invalidated";

interface Visits {
	/** Entries copied out of the session's list. */
	copied: number;
	/** Start markers whose data was read. */
	readonly markers: Set<CustomEntry>;
	/** `job_result` entries whose data was read. */
	readonly jobs: Set<CustomEntry>;
	/** Positions of the loaded branch read. */
	readonly branch: Set<number>;
	/** The run time each drawn tool card shows, in drawing order. */
	readonly elapsed: unknown[];
	/** Whether a drawn result's call has no marker that names a time anywhere in the session. */
	unmarked: boolean;
	/** Whether a walk of the branch from the compaction's kept entry on finds the start of every drawn result's call. */
	keptHoldsStarts: boolean;
}

/** Make each read of `entry.data` note `entry` in `seen`. */
function countDataReads(entry: CustomEntry, seen: Set<CustomEntry>): void {
	const value = entry.data;
	Object.defineProperty(entry, "data", {
		get(): unknown {
			seen.add(entry);
			return value;
		},
		enumerable: true,
		configurable: true,
	});
}

/** What one replay of the newest rounds of a session of `rounds` rounds of `shape` reads. */
function visitsOfReplay(rounds: number, shape: Shape): Visits {
	const ctx = createInteractiveModeContext();
	const manager = ctx.sessionManager;
	const replayed: AgentMessage[] = [];
	let kept: string | undefined;
	let first: string | undefined;
	for (let round = 0; round < rounds; round++) {
		const at = T0 + round * 10_000;
		const newest = round === rounds - 1;
		const callId = shape === "retried" && newest ? `call-${RETRIED_ROUND}` : `call-${round}`;
		const neverRan = shape === "never ran" && newest;
		const marked = shape === "marked" || (shape !== "legacy" && !newest);
		const prompt: UserMessage = {
			role: "user",
			content: [{ type: "text", text: `Request ${round}` }],
			timestamp: at,
		};
		const call: AssistantMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: callId, name: "bash", arguments: { command: `make ${round}` } }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage: ZERO_USAGE,
			stopReason: neverRan ? "length" : "toolUse",
			timestamp: at + 1_000,
		};
		const result: ToolResultMessage = neverRan
			? createSyntheticToolResultMessage(
					{ type: "toolCall", id: callId, name: "bash", arguments: { command: `make ${round}` } },
					"length",
				)
			: {
					role: "toolResult",
					toolCallId: callId,
					toolName: "bash",
					content: [{ type: "text", text: "ok" }],
					isError: false,
					timestamp: at + 3_000,
				};
		const answer: AssistantMessage = {
			...call,
			content: [{ type: "text", text: `Done ${round}` }],
			stopReason: "stop",
		};
		const promptId = manager.appendMessage(prompt);
		first ??= promptId;
		if (round === rounds - REPLAYED_ROUNDS) kept = promptId;
		manager.appendMessage(call);
		const start = { toolCallId: callId, toolName: "bash", startedAt: new Date(at + 2_000).toISOString() };
		if (marked) manager.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, start);
		else if (newest && shape === "marked elsewhere") {
			// Under the first prompt, off the branch the rounds go on: the leaf returns to the call after it.
			const leaf = manager.getLeafId()!;
			manager.branch(first);
			manager.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, start);
			manager.branch(leaf);
		} else if (newest && shape === "invalidated") {
			const marker = manager.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, start);
			manager.updateEntryBody(marker, entry => {
				if (entry.type === "custom") entry.data = { ...start, startedAt: "not a time" };
			});
		}
		manager.appendMessage(result);
		if (round % JOB_EVERY === 0) {
			manager.appendCustomEntry(JOB_RESULT_CUSTOM_TYPE, {
				toolCallId: callId,
				toolName: "bash",
				result: { content: [{ type: "text", text: "built" }], details: {}, isError: false },
			});
		}
		manager.appendMessage(answer);
		if (round >= rounds - REPLAYED_ROUNDS) replayed.push(prompt, call, result, answer);
	}
	if (shape === "retried") manager.appendCompaction("Summary", undefined, kept!, 1_000);
	const context = { messages: replayed } as SessionContext;
	manager.readReducer(turnTailReducer, undefined);

	const drawn = replayed.flatMap(message => (message.role === "toolResult" ? [message.toolCallId] : []));
	const starts = toolExecutionStartTimes(manager.getEntries());
	const loaded = manager.getLoadedBranch();
	const fromKept = toolExecutionStartTimes(loaded.slice(loaded.findIndex(entry => entry.id === kept)));
	const visits: Visits = {
		copied: 0,
		markers: new Set(),
		jobs: new Set(),
		branch: new Set(),
		elapsed: [],
		unmarked: drawn.some(id => !starts.has(id)),
		keptHoldsStarts: drawn.every(id => fromKept.has(id)),
	};
	for (const entry of manager.getEntriesView()) {
		if (entry.type !== "custom") continue;
		if (entry.customType === TOOL_EXECUTION_START_CUSTOM_TYPE) countDataReads(entry, visits.markers);
		else if (entry.customType === JOB_RESULT_CUSTOM_TYPE) countDataReads(entry, visits.jobs);
	}
	const getEntries = manager.getEntries.bind(manager);
	manager.getEntries = () => {
		const entries = getEntries();
		visits.copied += entries.length;
		return entries;
	};
	// One view per branch array, as the manager hands out one: a reader may compare the branch it holds with it.
	const getLoadedBranch = manager.getLoadedBranch.bind(manager);
	let counted: { readonly of: readonly SessionEntry[]; readonly view: readonly SessionEntry[] } | undefined;
	manager.getLoadedBranch = () => {
		const branch = getLoadedBranch();
		if (counted?.of !== branch) {
			const view = new Proxy(branch, {
				get(target, key, receiver) {
					if (typeof key === "string" && /^(0|[1-9]\d*)$/.test(key)) visits.branch.add(Number(key));
					return Reflect.get(target, key, receiver);
				},
			});
			counted = { of: branch, view };
		}
		return counted.view;
	};
	new UiHelpers(ctx).renderSessionContext(context);
	for (const block of ctx.shell.transcript.blocks()) {
		const entry = ctx.transcriptEntry(block);
		if (entry?.kind === "tool") visits.elapsed.push(entry.tool.call?.state().elapsedMs);
	}
	return visits;
}

const SIZES = { small: 200, large: 2_000 } as const;
const SHAPES = [
	"marked",
	"newest unmarked",
	"legacy",
	"never ran",
	"retried",
	"marked elsewhere",
	"invalidated",
] as const satisfies readonly Shape[];
const BOUNDED: readonly { shape: Shape; title: string }[] = [
	{ shape: "marked", title: "every call has a marker" },
	{ shape: "newest unmarked", title: "the newest drawn call has none" },
	{ shape: "legacy", title: "no call has one, as on a session written before markers" },
	{ shape: "never ran", title: "the newest drawn call is a fork's result for a call that never ran" },
];
const UNTIMED: readonly { shape: Shape; title: string; unmarked: boolean }[] = [
	{ shape: "marked elsewhere", title: "its only valid marker lies on another branch", unmarked: false },
	{ shape: "invalidated", title: "a change in place made its only marker's time invalid", unmarked: true },
];

describe("a transcript replay", () => {
	const visits = new Map<Shape, { small: Visits; large: Visits }>();
	beforeAll(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
		for (const shape of SHAPES) {
			visits.set(shape, { small: visitsOfReplay(SIZES.small, shape), large: visitsOfReplay(SIZES.large, shape) });
		}
	}, 120_000);
	afterAll(() => {
		resetSettingsForTest();
	});

	it("copies no list of the session's entries", () => {
		const { small, large } = visits.get("marked")!;
		// A regression copies every entry on each replay: about 10,000 at 2,000 rounds.
		expect(large.copied).toBeLessThanOrEqual(small.copied + SLACK);
	});

	it("reads the start markers of the calls it draws, not of every call", () => {
		const { small, large } = visits.get("marked")!;
		expect(large.markers.size).toBeLessThanOrEqual(small.markers.size + SLACK);
	});

	it("reads the settled job frames of the calls it draws, not of every job", () => {
		const { small, large } = visits.get("marked")!;
		expect(large.jobs.size).toBeLessThanOrEqual(small.jobs.size + SLACK);
	});

	it.each(BOUNDED)("reads the branch back over the rounds it draws only when $title", ({ shape }) => {
		const { small, large } = visits.get(shape)!;
		// Control: a drawn call with no marker anywhere, which a walk asking for every drawn result reads the whole
		// branch for.
		expect(small.unmarked).toBe(shape !== "marked");
		expect(large.unmarked).toBe(shape !== "marked");
		expect(large.branch.size).toBeLessThanOrEqual(small.branch.size + SLACK);
	});

	it("dates a drawn retry from its only marker, before the compacted tail", () => {
		for (const [size, rounds] of Object.entries(SIZES) as [keyof typeof SIZES, number][]) {
			const replay = visits.get("retried")![size];
			// Control: a walk that stopped at the compaction's kept entry would leave the retry untimed.
			expect({ size, keptHoldsStarts: replay.keptHoldsStarts }).toEqual({ size, keptHoldsStarts: false });
			// The retry's result at its round's time, its start at the older round's marker.
			const elapsed = rounds * 10_000 - 10_000 + 3_000 - (RETRIED_ROUND * 10_000 + 2_000);
			expect({ size, elapsed: replay.elapsed.at(-1) }).toEqual({ size, elapsed });
		}
	});

	it.each(UNTIMED)("leaves a drawn call untimed when $title", ({ shape, unmarked }) => {
		// No bound on the walk: the session keeps the call's id from its marker, so the walk reads the whole selected
		// range and finds no valid start there.
		for (const size of Object.keys(SIZES) as (keyof typeof SIZES)[]) {
			const replay = visits.get(shape)![size];
			expect({ size, unmarked: replay.unmarked }).toEqual({ size, unmarked });
			expect({ size, elapsed: replay.elapsed.at(-1) }).toEqual({ size, elapsed: undefined });
		}
	});
});
